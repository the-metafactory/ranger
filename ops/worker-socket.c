#define _GNU_SOURCE
#define _DARWIN_C_SOURCE
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <poll.h>
#include <signal.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/un.h>
#include <sys/wait.h>
#include <unistd.h>

static bool peer(int fd, uid_t expected) {
#ifdef __APPLE__
    uid_t uid;
    gid_t gid;
    return getpeereid(fd, &uid, &gid) == 0 && uid == expected;
#elif defined(__linux__)
    struct ucred cred;
    socklen_t size = sizeof cred;
    return getsockopt(fd, SOL_SOCKET, SO_PEERCRED, &cred, &size) == 0 &&
           size == sizeof cred && cred.uid == expected;
#else
#error Unsupported peer credential API
#endif
}

static bool trusted(const char *path, uid_t owner, bool private) {
    char dir[PATH_MAX], canonical[PATH_MAX];
    if (path[0] != '/' || strlen(path) >= sizeof dir || strpbrk(path, "\r\n")) return false;
    strcpy(dir, path);
    char *slash = strrchr(dir, '/');
    if (slash == dir || !slash[1] || !strcmp(slash, "/.") || !strcmp(slash, "/..")) return false;
    *slash = 0;
    if (!realpath(dir, canonical) || strcmp(dir, canonical)) return false;
    struct stat info;
    if (lstat(dir, &info) || info.st_uid != owner || (info.st_mode & (private ? 077 : 022))) return false;
    for (;;) {
        if (lstat(dir, &info) || !S_ISDIR(info.st_mode)) return false;
        if (info.st_uid != 0 && info.st_uid != owner) return false;
        if ((info.st_mode & 022) && (info.st_uid != 0 || !(info.st_mode & S_ISVTX))) return false;
        slash = strrchr(dir, '/');
        if (slash == dir) return true;
        *slash = 0;
    }
}

static bool pin(const char *path, bool executable) {
    struct stat info;
    if (lstat(path, &info) || !S_ISREG(info.st_mode) || info.st_nlink != 1) return false;
    if (info.st_uid != geteuid() && !(executable && info.st_uid == 0)) return false;
    if (!trusted(path, info.st_uid, !executable)) return false;
    return executable ? !(info.st_mode & 06022) && !access(path, X_OK) : (info.st_mode & 07777) == 0600;
}

static bool transfer(int from, int to) {
    char buf[32768];
    bool sent = false;
    for (;;) {
        ssize_t size = read(from, buf, sizeof buf);
        if (size < 0 && errno == EINTR) continue;
        if (size <= 0) return size == 0 && sent;
        for (ssize_t offset = 0; offset < size;) {
            ssize_t count = write(to, buf + offset, size - offset);
            if (count < 0 && errno == EINTR) continue;
            if (count <= 0) return false;
            offset += count;
        }
        sent = true;
    }
}

static bool close_inherited(void) {
    DIR *files = opendir("/dev/fd");
    if (!files) return false;
    for (;;) {
        errno = 0;
        struct dirent *entry = readdir(files);
        if (!entry) break;
        int fd = atoi(entry->d_name);
        if (fd > STDERR_FILENO && fd != dirfd(files) && close(fd)) break;
    }
    int error = errno;
    return closedir(files) == 0 && !error;
}

static volatile sig_atomic_t stopping;
static void drain(int sig) {
    (void)sig;
    stopping = 1;
}

static void execute(int fd, char *receiver, char *config) {
    if (setsid() < 0 || chdir("/") || fcntl(fd, F_SETFL, 0)) _exit(1);
    if (dup2(fd, STDIN_FILENO) < 0 || dup2(fd, STDOUT_FILENO) < 0) _exit(1);
    close(fd);
    if (!pin(receiver, true) || !pin(config, false)) _exit(1);
    char *args[] = { receiver, "--local-stdio", "--config", config, NULL };
    char *env[] = { "PATH=/usr/bin:/bin:/usr/sbin:/sbin", NULL };
    execve(receiver, args, env);
    _exit(1);
}

static int reap(int active) {
    while (waitpid(-1, NULL, WNOHANG) > 0) active--;
    return active;
}

static int serve(int fd, struct sockaddr_un *addr, uid_t uid, char *receiver, char *config) {
    const char *path = addr->sun_path;
    if (!trusted(path, geteuid(), false) || !pin(receiver, true) || !pin(config, false)) return 1;
    struct sigaction action = { .sa_handler = drain };
    sigemptyset(&action.sa_mask);
    if (sigaction(SIGTERM, &action, NULL) || sigaction(SIGINT, &action, NULL)) return 1;
    umask(077);
    if (bind(fd, (struct sockaddr *)addr, sizeof *addr)) return 1;
    struct stat original, current;
    if (lstat(path, &original) || !S_ISSOCK(original.st_mode) || original.st_uid != geteuid()) return 1;
    int active = 0;
    struct pollfd listener = { .fd = fd, .events = POLLIN };
    if (!fcntl(fd, F_SETFL, O_NONBLOCK) && !listen(fd, 8) && !chmod(path, 0666)) {
        while (!stopping) {
            active = reap(active);
            int ready = poll(&listener, 1, 250);
            if (!ready || (ready < 0 && errno == EINTR)) continue;
            if (ready < 0 || !(listener.revents & POLLIN)) break;
            int client = accept(fd, NULL, NULL);
            if (client < 0 && (errno == EINTR || errno == ECONNABORTED || errno == EAGAIN || errno == EWOULDBLOCK)) continue;
            if (client < 0) break;
            active = reap(active);
            if (!stopping && active < 4 && peer(client, uid)) {
                pid_t child = fork();
                if (child == 0) {
                    close(fd);
                    execute(client, receiver, config);
                }
                if (child > 0) active++;
            }
            close(client);
        }
    }
    close(fd);
    while (waitpid(-1, NULL, 0) > 0 || errno == EINTR) {}
    if (lstat(path, &current) || original.st_dev != current.st_dev || original.st_ino != current.st_ino || unlink(path)) return 1;
    return stopping ? 0 : 1;
}

int main(int argc, char **argv) {
    bool client = argc == 4 && !strcmp(argv[1], "connect");
    if (!client && !(argc == 6 && !strcmp(argv[1], "listen"))) return 1;
    if (getuid() != geteuid() || getgid() != getegid() || !geteuid()) return 1;
    if (argv[3][0] == '0' || !*argv[3] || argv[3][strspn(argv[3], "0123456789")]) return 1;
    errno = 0;
    unsigned long parsed = strtoul(argv[3], NULL, 10);
    if (errno || parsed >= UINT32_MAX) return 1;
    uid_t uid = (uid_t)parsed;
#ifndef RANGER_SOCKET_TEST_SAME_UID
    if (uid == geteuid()) return 1;
#endif
    struct sockaddr_un addr = { .sun_family = AF_UNIX };
    if (strlen(argv[2]) >= sizeof addr.sun_path) return 1;
    strcpy(addr.sun_path, argv[2]);
    if (!client && !close_inherited()) return 1;
    int fd = socket(AF_UNIX, SOCK_STREAM, 0);
    if (fd < 3) return 1;
    if (!client) return serve(fd, &addr, uid, argv[4], argv[5]);
    if (signal(SIGPIPE, SIG_IGN) == SIG_ERR) return 1;
    if (!trusted(argv[2], uid, false) || connect(fd, (struct sockaddr *)&addr, sizeof addr) || !peer(fd, uid)) return 1;
    return transfer(STDIN_FILENO, fd) && !shutdown(fd, SHUT_WR) && transfer(fd, STDOUT_FILENO) ? 0 : 1;
}
