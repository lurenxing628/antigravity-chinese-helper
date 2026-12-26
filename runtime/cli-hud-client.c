// Thin native macOS Mach-O client for the resident CLI HUD worker.
// Speaks a compact binary framing protocol over a 0600 Unix domain socket,
// auto-spawns the background worker on miss/version-mismatch, and transparently
// falls back to executing cli-hud.mjs directly so statusLine never stalls.
#include <arpa/inet.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <poll.h>
#include <signal.h>
#include <spawn.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/time.h>
#include <sys/uio.h>
#include <sys/un.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

extern char **environ;

#define PROTO_VERSION 1u
#define MAX_STDIN_BYTES (2u * 1024u * 1024u)
#define MAX_RESP_BYTES (2u * 1024u * 1024u)
#define SOCKET_TIMEOUT_MS 1500
#define DAEMON_RETRY_COUNT 10
#define DAEMON_RETRY_SLEEP_NS (8L * 1000L * 1000L)

#define RESP_STATUS_OK 0u
#define RESP_STATUS_ERROR 1u
#define RESP_STATUS_MISMATCH 2u

enum rpc_outcome {
    RPC_EXIT_OK = 0,
    RPC_EXIT_APP_ERROR = 1,
    RPC_MISMATCH = 2,
    RPC_CONNECT_FAILED = 3,
    RPC_IO_FAILED = 4,
    RPC_TIMEOUT = 5
};

static void strip_trailing_slashes(char *path) {
    size_t len = strlen(path);
    while (len > 1 && path[len - 1] == '/') {
        path[--len] = '\0';
    }
}

static int mkdir_p(const char *dir, mode_t mode) {
    char tmp[PATH_MAX];
    size_t len = strlen(dir);
    if (len == 0 || len >= sizeof(tmp)) return -1;
    memcpy(tmp, dir, len + 1);
    strip_trailing_slashes(tmp);

    for (char *p = tmp + 1; *p; p++) {
        if (*p == '/') {
            *p = '\0';
            if (mkdir(tmp, mode) < 0 && errno != EEXIST) return -1;
            *p = '/';
        }
    }
    if (mkdir(tmp, mode) < 0 && errno != EEXIST) return -1;
    return 0;
}

static int exec_direct_hud(const char *node_path, const char *hud_script) {
    char *argv_exec[] = {
        (char *)node_path,
        (char *)"--experimental-sqlite",
        (char *)"--disable-warning=ExperimentalWarning",
        (char *)hud_script,
        NULL
    };
    execv(node_path, argv_exec);
    fprintf(stderr, "状态栏：无法启动 Node (%s): %s\n", node_path, strerror(errno));
    return 1;
}

static int write_all_fd(int fd, const uint8_t *buf, size_t len) {
    size_t sent = 0;
    while (sent < len) {
        ssize_t n = write(fd, buf + sent, len - sent);
        if (n > 0) {
            sent += (size_t)n;
        } else if (n < 0 && errno == EINTR) {
            continue;
        } else if (n < 0 && (errno == EAGAIN || errno == EWOULDBLOCK)) {
            struct pollfd pfd;
            pfd.fd = fd;
            pfd.events = POLLOUT;
            pfd.revents = 0;
            int pr;
            do {
                pr = poll(&pfd, 1, SOCKET_TIMEOUT_MS);
            } while (pr < 0 && errno == EINTR);
            if (pr == 0) {
                errno = ETIMEDOUT;
                return -1;
            }
            if (pr < 0) return -1;
            if (pfd.revents & (POLLERR | POLLHUP | POLLNVAL)) {
                errno = EPIPE;
                return -1;
            }
        } else {
            return -1;
        }
    }
    return 0;
}

static int writev_all_fd(int fd, struct iovec *iov, int iovcnt) {
    int idx = 0;
    while (idx < iovcnt) {
        if (iov[idx].iov_len == 0) {
            idx++;
            continue;
        }
        ssize_t n = writev(fd, iov + idx, iovcnt - idx);
        if (n > 0) {
            size_t rem = (size_t)n;
            while (idx < iovcnt && rem >= iov[idx].iov_len) {
                rem -= iov[idx].iov_len;
                idx++;
            }
            if (idx < iovcnt && rem > 0) {
                iov[idx].iov_base = (uint8_t *)iov[idx].iov_base + rem;
                iov[idx].iov_len -= rem;
            }
        } else if (n == 0) {
            errno = 0;
            return -1;
        } else if (errno == EINTR) {
            continue;
        } else {
            return -1;
        }
    }
    return 0;
}

static int read_exact_fd(int fd, uint8_t *buf, size_t len) {
    size_t got = 0;
    while (got < len) {
        ssize_t n = read(fd, buf + got, len - got);
        if (n > 0) {
            got += (size_t)n;
        } else if (n == 0) {
            errno = 0;
            return -1;
        } else if (errno == EINTR) {
            continue;
        } else {
            return -1;
        }
    }
    return 0;
}

static int read_all_stdin(uint8_t **out_buf, size_t *out_len) {
    size_t cap = 4096;
    size_t len = 0;
    uint8_t *buf = malloc(cap);
    if (!buf) return -1;

    for (;;) {
        if (len == cap) {
            if (cap > MAX_STDIN_BYTES) {
                free(buf);
                errno = EFBIG;
                return -1;
            }
            size_t next_cap = cap * 2;
            if (next_cap > MAX_STDIN_BYTES + 1) next_cap = MAX_STDIN_BYTES + 1;
            uint8_t *grown = realloc(buf, next_cap);
            if (!grown) {
                free(buf);
                return -1;
            }
            buf = grown;
            cap = next_cap;
        }

        size_t space = cap - len;
        ssize_t n = read(STDIN_FILENO, buf + len, space);
        if (n > 0) {
            len += (size_t)n;
            if (len > MAX_STDIN_BYTES) {
                free(buf);
                errno = EFBIG;
                return -1;
            }
        } else if (n == 0) {
            break;
        } else if (errno == EINTR) {
            continue;
        } else if (errno == EAGAIN || errno == EWOULDBLOCK) {
            struct pollfd pfd;
            pfd.fd = STDIN_FILENO;
            pfd.events = POLLIN;
            pfd.revents = 0;
            int pr;
            do {
                pr = poll(&pfd, 1, SOCKET_TIMEOUT_MS);
            } while (pr < 0 && errno == EINTR);
            if (pr <= 0) {
                free(buf);
                errno = ETIMEDOUT;
                return -1;
            }
        } else {
            free(buf);
            return -1;
        }
    }

    *out_buf = buf;
    *out_len = len;
    return 0;
}

static size_t append_meta_kv(char *dst, size_t pos, size_t cap, const char *key, const char *val) {
    if (!val || val[0] == '\0') return pos;
    size_t klen = strlen(key);
    size_t vlen = strlen(val);
    if (pos + klen + 1 + vlen + 1 > cap) return pos;
    memcpy(dst + pos, key, klen);
    pos += klen;
    dst[pos++] = '=';
    memcpy(dst + pos, val, vlen);
    pos += vlen;
    dst[pos++] = '\0';
    return pos;
}

static size_t build_meta(char *buf, size_t cap, const char *state_dir) {
    size_t pos = 0;
    pos = append_meta_kv(buf, pos, cap, "runId", getenv("ANTIGRAVITY_HELPER_CLI_HUD_RUN"));
    pos = append_meta_kv(buf, pos, cap, "home", getenv("HOME"));
    pos = append_meta_kv(buf, pos, cap, "stateDir", state_dir);

    char cwd[PATH_MAX];
    if (getcwd(cwd, sizeof(cwd)) != NULL) {
        pos = append_meta_kv(buf, pos, cap, "cwd", cwd);
    }

    if (isatty(STDOUT_FILENO)) {
        struct winsize ws;
        if (ioctl(STDOUT_FILENO, TIOCGWINSZ, &ws) == 0 && ws.ws_col > 0) {
            char cols[32];
            snprintf(cols, sizeof(cols), "%u", (unsigned)ws.ws_col);
            pos = append_meta_kv(buf, pos, cap, "columns", cols);
        }
    }
    return pos;
}

static enum rpc_outcome try_daemon_rpc(
    const struct sockaddr_un *addr,
    const char *runtime_dir,
    const char *meta,
    size_t meta_len,
    const uint8_t *stdin_buf,
    size_t stdin_len
) {
    int fd = socket(AF_UNIX, SOCK_STREAM, 0);
    if (fd < 0) return RPC_CONNECT_FAILED;

    int one = 1;
    (void)setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &one, sizeof(one));

    struct timeval tv;
    tv.tv_sec = SOCKET_TIMEOUT_MS / 1000;
    tv.tv_usec = (SOCKET_TIMEOUT_MS % 1000) * 1000;
    (void)setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof(tv));
    (void)setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &tv, sizeof(tv));

    int cr;
    do {
        cr = connect(fd, (const struct sockaddr *)addr, (socklen_t)sizeof(*addr));
    } while (cr < 0 && errno == EINTR);
    if (cr < 0) {
        close(fd);
        return RPC_CONNECT_FAILED;
    }

    size_t runtime_len = strlen(runtime_dir);
    uint8_t head[12];
    memcpy(head, "AGHD", 4);
    uint32_t ver_be = htonl(PROTO_VERSION);
    uint32_t rdir_be = htonl((uint32_t)runtime_len);
    memcpy(head + 4, &ver_be, 4);
    memcpy(head + 8, &rdir_be, 4);

    uint32_t meta_be = htonl((uint32_t)meta_len);
    uint32_t payload_be = htonl((uint32_t)stdin_len);

    struct iovec iov[6];
    iov[0].iov_base = head;
    iov[0].iov_len = sizeof(head);
    iov[1].iov_base = (void *)runtime_dir;
    iov[1].iov_len = runtime_len;
    iov[2].iov_base = &meta_be;
    iov[2].iov_len = sizeof(meta_be);
    iov[3].iov_base = (void *)meta;
    iov[3].iov_len = meta_len;
    iov[4].iov_base = &payload_be;
    iov[4].iov_len = sizeof(payload_be);
    iov[5].iov_base = (void *)stdin_buf;
    iov[5].iov_len = stdin_len;

    if (writev_all_fd(fd, iov, 6) < 0) {
        int err = errno;
        close(fd);
        return (err == EAGAIN || err == EWOULDBLOCK) ? RPC_TIMEOUT : RPC_IO_FAILED;
    }

    uint8_t resp_hdr[12];
    if (read_exact_fd(fd, resp_hdr, sizeof(resp_hdr)) < 0) {
        int err = errno;
        close(fd);
        return (err == EAGAIN || err == EWOULDBLOCK) ? RPC_TIMEOUT : RPC_IO_FAILED;
    }
    if (memcmp(resp_hdr, "AGHR", 4) != 0) {
        close(fd);
        return RPC_IO_FAILED;
    }

    uint8_t status = resp_hdr[4];
    uint32_t out_len_be = 0;
    memcpy(&out_len_be, resp_hdr + 8, 4);
    uint32_t out_len = ntohl(out_len_be);

    if (status == RESP_STATUS_MISMATCH) {
        close(fd);
        return RPC_MISMATCH;
    }
    if (out_len > MAX_RESP_BYTES) {
        close(fd);
        return RPC_IO_FAILED;
    }

    uint8_t *resp_body = NULL;
    if (out_len > 0) {
        resp_body = malloc(out_len);
        if (!resp_body) {
            close(fd);
            return RPC_IO_FAILED;
        }
        if (read_exact_fd(fd, resp_body, out_len) < 0) {
            int err = errno;
            free(resp_body);
            close(fd);
            return (err == EAGAIN || err == EWOULDBLOCK) ? RPC_TIMEOUT : RPC_IO_FAILED;
        }
    }
    close(fd);

    if (status == RESP_STATUS_OK) {
        if (out_len > 0) (void)write_all_fd(STDOUT_FILENO, resp_body, out_len);
        free(resp_body);
        return RPC_EXIT_OK;
    }
    if (status == RESP_STATUS_ERROR) {
        if (out_len > 0) (void)write_all_fd(STDERR_FILENO, resp_body, out_len);
        free(resp_body);
        return RPC_EXIT_APP_ERROR;
    }

    free(resp_body);
    return RPC_IO_FAILED;
}

static void spawn_daemon(
    const char *node_path,
    const char *daemon_script,
    const char *sock_path,
    const char *runtime_dir
) {
    posix_spawnattr_t attr;
    posix_spawn_file_actions_t actions;
    if (posix_spawnattr_init(&attr) != 0) return;
    if (posix_spawn_file_actions_init(&actions) != 0) {
        posix_spawnattr_destroy(&attr);
        return;
    }

    short flags = POSIX_SPAWN_CLOEXEC_DEFAULT | POSIX_SPAWN_SETSIGDEF;
#ifdef POSIX_SPAWN_SETSID
    flags |= POSIX_SPAWN_SETSID;
#endif
    sigset_t sigdef;
    sigemptyset(&sigdef);
    sigaddset(&sigdef, SIGPIPE);
    sigaddset(&sigdef, SIGINT);
    sigaddset(&sigdef, SIGTERM);
    sigaddset(&sigdef, SIGHUP);

    int err = posix_spawnattr_setflags(&attr, flags);
    if (!err) err = posix_spawnattr_setsigdefault(&attr, &sigdef);
    if (!err) err = posix_spawn_file_actions_addopen(&actions, STDIN_FILENO, "/dev/null", O_RDONLY, 0);
    if (!err) err = posix_spawn_file_actions_addopen(&actions, STDOUT_FILENO, "/dev/null", O_WRONLY, 0);
    if (!err) err = posix_spawn_file_actions_addopen(&actions, STDERR_FILENO, "/dev/null", O_WRONLY, 0);

    if (!err) {
        char *argv_daemon[] = {
            (char *)node_path,
            (char *)"--experimental-sqlite",
            (char *)"--disable-warning=ExperimentalWarning",
            (char *)daemon_script,
            (char *)"--socket",
            (char *)sock_path,
            (char *)"--runtime-dir",
            (char *)runtime_dir,
            NULL
        };
        pid_t pid = 0;
        (void)posix_spawn(&pid, node_path, &actions, &attr, argv_daemon, environ);
    }

    posix_spawn_file_actions_destroy(&actions);
    posix_spawnattr_destroy(&attr);
}

static int fallback_pipe_hud(
    const char *node_path,
    const char *hud_script,
    const uint8_t *stdin_buf,
    size_t stdin_len
) {
    int pipefd[2];
    if (pipe(pipefd) < 0) {
        fprintf(stderr, "状态栏：无法创建回退管道: %s\n", strerror(errno));
        return 1;
    }

    posix_spawn_file_actions_t actions;
    if (posix_spawn_file_actions_init(&actions) != 0) {
        close(pipefd[0]);
        close(pipefd[1]);
        return 1;
    }
    int err = posix_spawn_file_actions_adddup2(&actions, pipefd[0], STDIN_FILENO);
    if (!err) err = posix_spawn_file_actions_addclose(&actions, pipefd[0]);
    if (!err) err = posix_spawn_file_actions_addclose(&actions, pipefd[1]);

    posix_spawnattr_t attr;
    int attr_ok = (posix_spawnattr_init(&attr) == 0);
    if (!err && attr_ok) {
        sigset_t sigdef;
        sigemptyset(&sigdef);
        sigaddset(&sigdef, SIGPIPE);
        (void)posix_spawnattr_setflags(&attr, POSIX_SPAWN_SETSIGDEF);
        (void)posix_spawnattr_setsigdefault(&attr, &sigdef);
    }

    pid_t pid = 0;
    if (!err) {
        char *argv_hud[] = {
            (char *)node_path,
            (char *)"--experimental-sqlite",
            (char *)"--disable-warning=ExperimentalWarning",
            (char *)hud_script,
            NULL
        };
        err = posix_spawn(&pid, node_path, &actions, attr_ok ? &attr : NULL, argv_hud, environ);
    }

    if (attr_ok) posix_spawnattr_destroy(&attr);
    posix_spawn_file_actions_destroy(&actions);
    close(pipefd[0]);

    if (err != 0) {
        close(pipefd[1]);
        fprintf(stderr, "状态栏：无法回退执行 cli-hud.mjs: %s\n", strerror(err));
        return 1;
    }

    if (stdin_len > 0) {
        (void)write_all_fd(pipefd[1], stdin_buf, stdin_len);
    }
    close(pipefd[1]);

    int status = 0;
    while (waitpid(pid, &status, 0) < 0) {
        if (errno == EINTR) continue;
        return 1;
    }
    if (WIFEXITED(status)) return WEXITSTATUS(status);
    if (WIFSIGNALED(status)) return 128 + WTERMSIG(status);
    return 1;
}

int main(int argc, char **argv) {
    signal(SIGPIPE, SIG_IGN);

    if (argc < 3 || argv[1][0] == '\0' || argv[2][0] == '\0') {
        fprintf(stderr, "Usage: cli-hud-client <nodePath> <runtimeDir>\n");
        return 1;
    }

    const char *node_path = argv[1];
    char runtime_dir[PATH_MAX];
    if (strlen(argv[2]) >= sizeof(runtime_dir)) {
        fprintf(stderr, "状态栏：runtimeDir 路径过长\n");
        return 1;
    }
    strcpy(runtime_dir, argv[2]);
    strip_trailing_slashes(runtime_dir);

    char hud_script[PATH_MAX];
    char daemon_script[PATH_MAX];
    int hud_n = snprintf(hud_script, sizeof(hud_script), "%s/cli-hud.mjs", runtime_dir);
    int daemon_n = snprintf(daemon_script, sizeof(daemon_script), "%s/cli-hud-daemon.mjs", runtime_dir);
    if (hud_n < 0 || (size_t)hud_n >= sizeof(hud_script) ||
        daemon_n < 0 || (size_t)daemon_n >= sizeof(daemon_script)) {
        fprintf(stderr, "状态栏：脚本路径过长\n");
        return 1;
    }

    const char *disable_daemon = getenv("ANTIGRAVITY_HELPER_HUD_DISABLE_DAEMON");
    if (disable_daemon && strcmp(disable_daemon, "1") == 0) {
        return exec_direct_hud(node_path, hud_script);
    }

    char state_dir[PATH_MAX];
    const char *env_state = getenv("ANTIGRAVITY_HELPER_CLI_STATE_DIR");
    if (env_state && env_state[0] != '\0') {
        if (strlen(env_state) >= sizeof(state_dir)) {
            return exec_direct_hud(node_path, hud_script);
        }
        strcpy(state_dir, env_state);
    } else {
        const char *home = getenv("HOME");
        if (!home || home[0] == '\0') {
            return exec_direct_hud(node_path, hud_script);
        }
        int sn = snprintf(state_dir, sizeof(state_dir),
            "%s/Library/Application Support/AntigravityChineseHelper/cli", home);
        if (sn < 0 || (size_t)sn >= sizeof(state_dir)) {
            return exec_direct_hud(node_path, hud_script);
        }
    }
    strip_trailing_slashes(state_dir);

    struct sockaddr_un addr;
    memset(&addr, 0, sizeof(addr));
    addr.sun_family = AF_UNIX;
    int sock_n = snprintf(addr.sun_path, sizeof(addr.sun_path), "%s/hud.sock", state_dir);
    if (sock_n < 0 || (size_t)sock_n >= sizeof(addr.sun_path)) {
        return exec_direct_hud(node_path, hud_script);
    }

    if (mkdir_p(state_dir, 0700) < 0) {
        return exec_direct_hud(node_path, hud_script);
    }

    uint8_t *stdin_buf = NULL;
    size_t stdin_len = 0;
    if (read_all_stdin(&stdin_buf, &stdin_len) < 0) {
        fprintf(stderr, "状态栏：读取输入失败: %s\n", strerror(errno));
        return 1;
    }

    char meta[PATH_MAX * 3 + 256];
    size_t meta_len = build_meta(meta, sizeof(meta), state_dir);

    enum rpc_outcome outcome = try_daemon_rpc(&addr, runtime_dir, meta, meta_len, stdin_buf, stdin_len);
    if (outcome == RPC_EXIT_OK || outcome == RPC_EXIT_APP_ERROR) {
        free(stdin_buf);
        return outcome == RPC_EXIT_OK ? 0 : 1;
    }

    if (outcome != RPC_TIMEOUT) {
        // Daemon missing, dead, or shutting down for a runtimeDir/source update:
        // launch a fresh background worker and poll briefly before falling back.
        spawn_daemon(node_path, daemon_script, addr.sun_path, runtime_dir);

        struct timespec sleep_ts;
        sleep_ts.tv_sec = 0;
        sleep_ts.tv_nsec = DAEMON_RETRY_SLEEP_NS;
        for (int attempt = 0; attempt < DAEMON_RETRY_COUNT; attempt++) {
            (void)nanosleep(&sleep_ts, NULL);
            outcome = try_daemon_rpc(&addr, runtime_dir, meta, meta_len, stdin_buf, stdin_len);
            if (outcome == RPC_EXIT_OK || outcome == RPC_EXIT_APP_ERROR) {
                free(stdin_buf);
                return outcome == RPC_EXIT_OK ? 0 : 1;
            }
            if (outcome != RPC_CONNECT_FAILED && outcome != RPC_MISMATCH) {
                break;
            }
        }
    }

    int code = fallback_pipe_hud(node_path, hud_script, stdin_buf, stdin_len);
    free(stdin_buf);
    return code;
}
