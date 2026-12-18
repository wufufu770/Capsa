/*
 * capsa sandbox init. Runs as the first process inside bubblewrap.
 * Applies Landlock, a default-deny seccomp allowlist, PDEATHSIG, and
 * close-on-exec for every fd above stderr, then execs the command.
 *
 * Exit 126 means a required primitive failed closed and the command was not run.
 */
#define _GNU_SOURCE

#include <errno.h>
#include <fcntl.h>
#include <linux/filter.h>
#include <linux/landlock.h>
#include <linux/openat2.h>
#include <linux/seccomp.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/prctl.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <sys/types.h>
#include <sys/un.h>
#include <netinet/in.h>
#include <arpa/inet.h>
#include <dirent.h>
#include <limits.h>
#include <signal.h>
#include <unistd.h>

#define FAIL_CLOSED 126
#define CLONE_NEWUSER 0x10000000UL
#define AUDIT_ARCH_X86_64 0xC000003EU
#define CLOSE_RANGE_CLOEXEC (1U << 2)
#define LANDLOCK_SCOPE_ABSTRACT_UNIX_SOCKET (1ULL << 0)

struct landlock_attr_v6 {
  uint64_t handled_access_fs;
  uint64_t handled_access_net;
  uint64_t scoped;
};

static void fail(const char *what) {
  fprintf(stderr, "capsa-sandbox: %s: %s\n", what, strerror(errno));
  _exit(FAIL_CLOSED);
}

static void fail_msg(const char *what) {
  fprintf(stderr, "capsa-sandbox: %s\n", what);
  _exit(FAIL_CLOSED);
}

static int open_path(const char *path) {
  int fd = open(path, O_PATH | O_CLOEXEC);
  if (fd < 0) fail(path);
  return fd;
}

static uint64_t fs_access_for_abi(int abi) {
  uint64_t access = LANDLOCK_ACCESS_FS_EXECUTE | LANDLOCK_ACCESS_FS_WRITE_FILE |
                    LANDLOCK_ACCESS_FS_READ_FILE | LANDLOCK_ACCESS_FS_READ_DIR |
                    LANDLOCK_ACCESS_FS_REMOVE_DIR | LANDLOCK_ACCESS_FS_REMOVE_FILE |
                    LANDLOCK_ACCESS_FS_MAKE_CHAR | LANDLOCK_ACCESS_FS_MAKE_DIR |
                    LANDLOCK_ACCESS_FS_MAKE_REG | LANDLOCK_ACCESS_FS_MAKE_SOCK |
                    LANDLOCK_ACCESS_FS_MAKE_FIFO | LANDLOCK_ACCESS_FS_MAKE_BLOCK |
                    LANDLOCK_ACCESS_FS_MAKE_SYM;
  if (abi >= 2) access |= LANDLOCK_ACCESS_FS_REFER;
  if (abi >= 3) access |= LANDLOCK_ACCESS_FS_TRUNCATE;
  return access;
}

static uint64_t read_only_access(void) {
  return LANDLOCK_ACCESS_FS_EXECUTE | LANDLOCK_ACCESS_FS_READ_FILE | LANDLOCK_ACCESS_FS_READ_DIR;
}

static void add_path_rule(int ruleset, const char *path, uint64_t allowed) {
  int fd = open_path(path);
  struct stat st;
  if (fstat(fd, &st) != 0) {
    int saved = errno;
    close(fd);
    errno = saved;
    fail(path);
  }
  if (!S_ISDIR(st.st_mode)) {
    const uint64_t file_rights = LANDLOCK_ACCESS_FS_EXECUTE | LANDLOCK_ACCESS_FS_WRITE_FILE |
                                 LANDLOCK_ACCESS_FS_READ_FILE | LANDLOCK_ACCESS_FS_TRUNCATE;
    allowed &= file_rights;
  }
  struct landlock_path_beneath_attr beneath = {
      .allowed_access = allowed,
      .parent_fd = fd,
  };
  if (syscall(__NR_landlock_add_rule, ruleset, LANDLOCK_RULE_PATH_BENEATH, &beneath, 0) != 0) {
    int saved = errno;
    close(fd);
    errno = saved;
    fail(path);
  }
  close(fd);
}

struct path_rule {
  const char *path;
  int writable;
};

static void apply_landlock(struct path_rule *rules, int nrules, int force_fail) {
  if (force_fail) fail_msg("landlock initialization failed");

  int abi = (int)syscall(__NR_landlock_create_ruleset, NULL, 0, LANDLOCK_CREATE_RULESET_VERSION);
  if (abi <= 0) fail("landlock abi");

  uint64_t fs = fs_access_for_abi(abi);
  int ruleset = -1;
  /* Network denial is the network namespace (--unshare-net), which keeps an
   * isolated loopback. Landlock's TCP hook would also block that loopback.
   * Abstract sockets are scoped here and isolated by the new netns. */
  if (abi >= 6) {
    struct landlock_attr_v6 attr = {
        .handled_access_fs = fs,
        .handled_access_net = 0,
        .scoped = LANDLOCK_SCOPE_ABSTRACT_UNIX_SOCKET,
    };
    ruleset = (int)syscall(__NR_landlock_create_ruleset, &attr, sizeof(attr), 0);
  }
  if (ruleset < 0) {
    struct landlock_ruleset_attr attr = {
        .handled_access_fs = fs,
        .handled_access_net = 0,
    };
    ruleset = (int)syscall(__NR_landlock_create_ruleset, &attr, sizeof(attr), 0);
  }
  if (ruleset < 0) fail("landlock_create_ruleset");

  for (int i = 0; i < nrules; i += 1) {
    uint64_t allowed = rules[i].writable ? fs : read_only_access();
    add_path_rule(ruleset, rules[i].path, allowed);
  }
  if (syscall(__NR_landlock_restrict_self, ruleset, 0) != 0) {
    int saved = errno;
    close(ruleset);
    errno = saved;
    fail("landlock_restrict_self");
  }
  close(ruleset);
}

/* Default-deny allowlist. Dangerous syscalls are absent, so they return EPERM.
 * clone and unshare are special-cased to reject CLONE_NEWUSER. clone3 is denied.
 */
static const int ALLOWED[] = {
    0,   1,   2,   3,   4,   5,   6,   7,   8,   9,   10,  11,  12,  13,  14,  15,  16,  17,
    18,  19,  20,  21,  22,  23,  24,  25,  26,  27,  28,  29,  30,  31,  32,  33,  34,  35,
    36,  37,  38,  39,  40,  41,  42,  43,  44,  45,  46,  47,  48,  49,  50,  51,  52,  53,
    54,  55,  57,  58,  59,  60,  61,  62,  63,  72,  73,  74,  75,  76,  77,  78,  79,  80,
    81,  82,  83,  84,  85,  86,  87,  88,  89,  90,  91,  92,  93,  94,  95,  96,  97,  98,
    99,  100, 102, 104, 105, 106, 107, 108, 109, 110, 111, 112, 113, 114, 115, 116, 117, 118,
    119, 120, 121, 122, 123, 124, 125, 127, 128, 129, 130, 131, 132, 133, 137, 138, 157, 158,
    160, 186, 188, 189, 190, 191, 192, 193, 194, 195, 196, 197, 198, 199, 200, 201, 202, 203,
    204, 213, 217, 218, 219, 220, 221, 222, 223, 224, 225, 226, 227, 228, 229, 230, 231, 232,
    233, 234, 235, 240, 241, 242, 243, 244, 245, 247, 251, 252, 253, 254, 255, 257, 258, 259,
    260, 261, 262, 263, 264, 265, 266, 267, 268, 269, 270, 271, 273, 275, 276, 277, 278, 280,
    281, 282, 283, 284, 285, 286, 287, 288, 289, 290, 291, 292, 293, 294, 295, 296, 297, 299,
    302, 305, 306, 307, 309, 314, 315, 316, 318, 319, 322, 324, 326, 327, 328, 332, 334, 424,
    434, 436, 437, 439, 441, 449, 451, 452, 454, 455, 459, 461};

static struct sock_filter FILTER[2048];
static unsigned short NFILTER;

static void emit(struct sock_filter insn) {
  if (NFILTER >= (unsigned short)(sizeof(FILTER) / sizeof(FILTER[0]))) fail_msg("seccomp program too large");
  FILTER[NFILTER++] = insn;
}

static void emit_flag_check(int nr) {
  /* if nr does not match, skip the 4-instruction handler */
  emit((struct sock_filter){BPF_JMP | BPF_JEQ | BPF_K, 0, 4, (uint32_t)nr});
  emit((struct sock_filter){BPF_LD | BPF_W | BPF_ABS, 0, 0, (uint32_t)offsetof(struct seccomp_data, args[0])});
  emit((struct sock_filter){BPF_JMP | BPF_JSET | BPF_K, 0, 1, CLONE_NEWUSER});
  emit((struct sock_filter){BPF_RET | BPF_K, 0, 0, SECCOMP_RET_ERRNO | EPERM});
  emit((struct sock_filter){BPF_RET | BPF_K, 0, 0, SECCOMP_RET_ALLOW});
  emit((struct sock_filter){BPF_LD | BPF_W | BPF_ABS, 0, 0, (uint32_t)offsetof(struct seccomp_data, nr)});
}

static void apply_seccomp(int force_fail) {
  if (force_fail) fail_msg("seccomp initialization failed");
  NFILTER = 0;
  emit((struct sock_filter){BPF_LD | BPF_W | BPF_ABS, 0, 0, (uint32_t)offsetof(struct seccomp_data, arch)});
  emit((struct sock_filter){BPF_JMP | BPF_JEQ | BPF_K, 1, 0, AUDIT_ARCH_X86_64});
  emit((struct sock_filter){BPF_RET | BPF_K, 0, 0, SECCOMP_RET_KILL_PROCESS});
  emit((struct sock_filter){BPF_LD | BPF_W | BPF_ABS, 0, 0, (uint32_t)offsetof(struct seccomp_data, nr)});
  emit_flag_check(56);   /* clone */
  emit_flag_check(272);  /* unshare */
  emit((struct sock_filter){BPF_JMP | BPF_JEQ | BPF_K, 0, 1, 435}); /* clone3 */
  emit((struct sock_filter){BPF_RET | BPF_K, 0, 0, SECCOMP_RET_ERRNO | EPERM});
  emit((struct sock_filter){BPF_LD | BPF_W | BPF_ABS, 0, 0, (uint32_t)offsetof(struct seccomp_data, nr)});

  const unsigned count = (unsigned)(sizeof(ALLOWED) / sizeof(ALLOWED[0]));
  for (unsigned i = 0; i < count; i += 1) {
    emit((struct sock_filter){BPF_JMP | BPF_JEQ | BPF_K, 0, 1, (uint32_t)ALLOWED[i]});
    emit((struct sock_filter){BPF_RET | BPF_K, 0, 0, SECCOMP_RET_ALLOW});
  }
  emit((struct sock_filter){BPF_RET | BPF_K, 0, 0, SECCOMP_RET_ERRNO | EPERM});

  if (prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) != 0) fail("PR_SET_NO_NEW_PRIVS");
  struct sock_fprog prog = {.len = NFILTER, .filter = FILTER};
  if (prctl(PR_SET_SECCOMP, SECCOMP_MODE_FILTER, &prog) != 0) fail("seccomp");
}

static void close_extra_fds(void) {
  if (syscall(__NR_close_range, 3, ~0U, CLOSE_RANGE_CLOEXEC) != 0) {
    for (int fd = 3; fd < 256; fd += 1) {
      int flags = fcntl(fd, F_GETFD);
      if (flags >= 0) fcntl(fd, F_SETFD, flags | FD_CLOEXEC);
    }
  }
}

static int reject_relative(const char *rel) {
  if (rel == NULL || rel[0] == '\0' || rel[0] == '/') return -1;
  if (strcmp(rel, "..") == 0 || strncmp(rel, "../", 3) == 0) return -1;
  if (strstr(rel, "/../") != NULL || (strlen(rel) >= 3 && strcmp(rel + strlen(rel) - 3, "/..") == 0))
    return -1;
  return 0;
}

static int open_beneath(int root, const char *rel, uint64_t flags) {
  if (reject_relative(rel) != 0) {
    errno = EPERM;
    return -1;
  }
  struct open_how how = {
      .flags = flags | O_CLOEXEC | O_NOFOLLOW,
      .mode = (flags & O_CREAT) ? 0644 : 0,
      .resolve = RESOLVE_BENEATH | RESOLVE_NO_SYMLINKS | RESOLVE_NO_MAGICLINKS,
  };
  return (int)syscall(__NR_openat2, root, rel, &how, sizeof(how));
}

static int ensure_parents(int root, const char *rel) {
  char buf[PATH_MAX];
  size_t len = strlen(rel);
  if (len >= sizeof(buf)) return -1;
  memcpy(buf, rel, len + 1);
  for (size_t i = 0; i < len; i += 1) {
    if (buf[i] != '/') continue;
    buf[i] = '\0';
    if (buf[0] != '\0') {
      int fd = open_beneath(root, buf, O_RDONLY | O_DIRECTORY);
      if (fd < 0 && errno == ENOENT) {
        if (mkdirat(root, buf, 0755) != 0 && errno != EEXIST) return -1;
      } else if (fd >= 0) {
        close(fd);
      } else if (errno != ENOENT) {
        return -1;
      }
    }
    buf[i] = '/';
  }
  return 0;
}

static int do_read(int root, const char *rel) {
  int fd = open_beneath(root, rel, O_RDONLY);
  if (fd < 0) return 2;
  char buf[8192];
  for (;;) {
    ssize_t n = read(fd, buf, sizeof(buf));
    if (n < 0) {
      close(fd);
      return 2;
    }
    if (n == 0) break;
    ssize_t off = 0;
    while (off < n) {
      ssize_t w = write(STDOUT_FILENO, buf + off, (size_t)(n - off));
      if (w < 0) {
        close(fd);
        return 2;
      }
      off += w;
    }
  }
  close(fd);
  return 0;
}

static int do_write(int root, const char *rel) {
  if (ensure_parents(root, rel) != 0) return 2;
  int fd = open_beneath(root, rel, O_WRONLY | O_CREAT | O_TRUNC);
  if (fd < 0) return 2;
  char buf[8192];
  for (;;) {
    ssize_t n = read(STDIN_FILENO, buf, sizeof(buf));
    if (n < 0) {
      close(fd);
      return 2;
    }
    if (n == 0) break;
    ssize_t off = 0;
    while (off < n) {
      ssize_t w = write(fd, buf + off, (size_t)(n - off));
      if (w < 0) {
        close(fd);
        return 2;
      }
      off += w;
    }
  }
  close(fd);
  return 0;
}

static int do_list(int root, const char *rel) {
  const char *path = (rel == NULL || rel[0] == '\0' || strcmp(rel, ".") == 0) ? "." : rel;
  int fd = open_beneath(root, path, O_RDONLY | O_DIRECTORY);
  if (fd < 0) return 2;
  DIR *dir = fdopendir(fd);
  if (dir == NULL) {
    close(fd);
    return 2;
  }
  struct dirent *ent;
  while ((ent = readdir(dir)) != NULL) {
    if (strcmp(ent->d_name, ".") == 0 || strcmp(ent->d_name, "..") == 0) continue;
    const char *suffix = ent->d_type == DT_DIR ? "/" : "";
    printf("%s%s\n", ent->d_name, suffix);
  }
  closedir(dir);
  return 0;
}

static int search_fd(int dirfd, const char *display, const char *needle) {
  DIR *dir = fdopendir(dirfd);
  if (dir == NULL) {
    close(dirfd);
    return 0;
  }
  struct dirent *ent;
  while ((ent = readdir(dir)) != NULL) {
    if (strcmp(ent->d_name, ".") == 0 || strcmp(ent->d_name, "..") == 0) continue;
    int child = (int)syscall(__NR_openat2, dirfd, ent->d_name,
                              &(struct open_how){.flags = O_RDONLY | O_CLOEXEC | O_NOFOLLOW,
                                                 .resolve = RESOLVE_BENEATH | RESOLVE_NO_SYMLINKS |
                                                            RESOLVE_NO_MAGICLINKS},
                              sizeof(struct open_how));
    if (child < 0) continue;
    struct stat st;
    if (fstat(child, &st) != 0) {
      close(child);
      continue;
    }
    char next[PATH_MAX];
    if (strcmp(display, ".") == 0) snprintf(next, sizeof(next), "%s", ent->d_name);
    else snprintf(next, sizeof(next), "%s/%s", display, ent->d_name);
    if (S_ISDIR(st.st_mode)) {
      search_fd(child, next, needle);
      continue;
    }
    if (!S_ISREG(st.st_mode)) {
      close(child);
      continue;
    }
    FILE *file = fdopen(child, "r");
    if (file == NULL) {
      close(child);
      continue;
    }
    char line[4096];
    int number = 1;
    while (fgets(line, sizeof(line), file) != NULL) {
      if (strstr(line, needle) != NULL) {
        size_t n = strlen(line);
        if (n > 0 && line[n - 1] == '\n') line[n - 1] = '\0';
        printf("%s:%d:%s\n", next, number, line);
      }
      number += 1;
    }
    fclose(file);
  }
  closedir(dir);
  return 0;
}

static int do_search(int root, const char *rel, const char *needle) {
  const char *path = (rel == NULL || rel[0] == '\0') ? "." : rel;
  int fd = open_beneath(root, path, O_RDONLY | O_DIRECTORY);
  if (fd < 0) return 2;
  return search_fd(fd, strcmp(path, ".") == 0 ? "." : path, needle);
}

static int do_quote(int root, const char *rel, int start, int end) {
  if (start < 1 || end < start) return 2;
  int fd = open_beneath(root, rel, O_RDONLY);
  if (fd < 0) return 2;
  FILE *file = fdopen(fd, "r");
  if (file == NULL) {
    close(fd);
    return 2;
  }
  char *line = NULL;
  size_t cap = 0;
  int number = 1;
  int wrote = 0;
  while (number <= end) {
    ssize_t n = getline(&line, &cap, file);
    if (n < 0) {
      free(line);
      fclose(file);
      return 2;
    }
    if (number >= start) {
      ssize_t off = 0;
      while (off < n) {
        ssize_t w = write(STDOUT_FILENO, line + off, (size_t)(n - off));
        if (w < 0) {
          free(line);
          fclose(file);
          return 2;
        }
        off += w;
      }
      wrote = 1;
    }
    number += 1;
  }
  free(line);
  fclose(file);
  return wrote ? 0 : 2;
}

static void report_errno(const char *name, long nr, long a0, long a1, long a2, long a3) {
  errno = 0;
  long rc = syscall(nr, a0, a1, a2, a3);
  int err = (rc < 0) ? errno : 0;
  printf("%s errno=%d\n", name, err);
}

static int selftest_syscalls(void) {
  report_errno("ptrace", 101, 0, 0, 0, 0);
  report_errno("mount", 165, 0, 0, 0, 0);
  report_errno("umount2", 166, (long)"/", 0, 0, 0);
  report_errno("bpf", 321, 0, 0, 0, 0);
  report_errno("userfaultfd", 323, 0, 0, 0, 0);
  report_errno("io_uring_setup", 425, 8, 0, 0, 0);
  report_errno("keyctl", 250, 0, 0, 0, 0);
  report_errno("kexec_load", 246, 0, 0, 0, 0);
  report_errno("clone_newuser", 56, CLONE_NEWUSER, 0, 0, 0);
  report_errno("unshare_newuser", 272, CLONE_NEWUSER, 0, 0, 0);
  report_errno("clone3", 435, 0, 0, 0, 0);
  return 0;
}

static int selftest_fds(void) {
  int leaks = 0;
  for (int fd = 3; fd < 256; fd += 1) {
    if (fcntl(fd, F_GETFD) >= 0) {
      printf("leak %d\n", fd);
      leaks += 1;
    }
  }
  printf("fd_leaks=%d\n", leaks);
  return leaks == 0 ? 0 : 1;
}

static int connect_ipv4(const char *ip, int port) {
  int fd = socket(AF_INET, SOCK_STREAM, 0);
  if (fd < 0) return errno;
  struct timeval tv = {.tv_sec = 1, .tv_usec = 0};
  setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &tv, sizeof(tv));
  struct sockaddr_in addr;
  memset(&addr, 0, sizeof(addr));
  addr.sin_family = AF_INET;
  addr.sin_port = htons((uint16_t)port);
  inet_pton(AF_INET, ip, &addr.sin_addr);
  int rc = connect(fd, (struct sockaddr *)&addr, sizeof(addr));
  int err = rc == 0 ? 0 : errno;
  close(fd);
  return err;
}

static int selftest_net(void) {
  int ext = connect_ipv4("1.1.1.1", 80);
  int loop = connect_ipv4("127.0.0.1", 1);
  printf("ipv4_external errno=%d\n", ext);
  printf("ipv4_loopback errno=%d\n", loop);
  int udp = socket(AF_INET, SOCK_DGRAM, 0);
  int udp_err = 0;
  if (udp < 0) udp_err = errno;
  else {
    struct sockaddr_in addr;
    memset(&addr, 0, sizeof(addr));
    addr.sin_family = AF_INET;
    addr.sin_port = htons(53);
    inet_pton(AF_INET, "8.8.8.8", &addr.sin_addr);
    char b = 0;
    if (sendto(udp, &b, 1, 0, (struct sockaddr *)&addr, sizeof(addr)) < 0) udp_err = errno;
    close(udp);
  }
  printf("udp_dns errno=%d\n", udp_err);
  int v6 = socket(AF_INET6, SOCK_STREAM, 0);
  int v6_err = 0;
  if (v6 < 0) v6_err = errno;
  else {
    struct timeval tv = {.tv_sec = 1, .tv_usec = 0};
    setsockopt(v6, SOL_SOCKET, SO_SNDTIMEO, &tv, sizeof(tv));
    struct sockaddr_in6 addr;
    memset(&addr, 0, sizeof(addr));
    addr.sin6_family = AF_INET6;
    addr.sin6_port = htons(80);
    inet_pton(AF_INET6, "2606:4700:4700::1111", &addr.sin6_addr);
    if (connect(v6, (struct sockaddr *)&addr, sizeof(addr)) < 0) v6_err = errno;
    close(v6);
  }
  printf("ipv6_external errno=%d\n", v6_err);
  const char *proxy = getenv("HTTP_PROXY");
  const char *proxys = getenv("HTTPS_PROXY");
  printf("http_proxy=%s\n", proxy == NULL ? "" : proxy);
  printf("https_proxy=%s\n", proxys == NULL ? "" : proxys);
  return 0;
}

static int selftest_abstract(const char *name) {
  int fd = socket(AF_UNIX, SOCK_STREAM, 0);
  if (fd < 0) {
    printf("abstract errno=%d\n", errno);
    return 0;
  }
  struct sockaddr_un addr;
  memset(&addr, 0, sizeof(addr));
  addr.sun_family = AF_UNIX;
  size_t len = strlen(name);
  if (len > sizeof(addr.sun_path) - 2) len = sizeof(addr.sun_path) - 2;
  addr.sun_path[0] = '\0';
  memcpy(addr.sun_path + 1, name, len);
  socklen_t addrlen = (socklen_t)(offsetof(struct sockaddr_un, sun_path) + 1 + len);
  int rc = connect(fd, (struct sockaddr *)&addr, addrlen);
  printf("abstract errno=%d\n", rc == 0 ? 0 : errno);
  close(fd);
  return rc == 0 ? 1 : 0;
}

static int selftest_fs_socket(const char *path) {
  int fd = socket(AF_UNIX, SOCK_STREAM, 0);
  if (fd < 0) {
    printf("fs_socket errno=%d\n", errno);
    return 0;
  }
  struct sockaddr_un addr;
  memset(&addr, 0, sizeof(addr));
  addr.sun_family = AF_UNIX;
  snprintf(addr.sun_path, sizeof(addr.sun_path), "%s", path);
  int rc = connect(fd, (struct sockaddr *)&addr, sizeof(addr));
  printf("fs_socket errno=%d\n", rc == 0 ? 0 : errno);
  close(fd);
  return rc == 0 ? 1 : 0;
}

static int run_selftest(const char *name, const char *extra) {
  if (strcmp(name, "syscalls") == 0) return selftest_syscalls();
  if (strcmp(name, "fds") == 0) return selftest_fds();
  if (strcmp(name, "net") == 0) return selftest_net();
  if (strcmp(name, "abstract") == 0) return selftest_abstract(extra == NULL ? "capsa" : extra);
  if (strcmp(name, "fs-socket") == 0) return selftest_fs_socket(extra == NULL ? "/tmp/none.sock" : extra);
  fprintf(stderr, "capsa-sandbox: unknown selftest %s\n", name);
  return 2;
}

static char *self_path(void) {
  static char buf[PATH_MAX];
  ssize_t n = readlink("/proc/self/exe", buf, sizeof(buf) - 1);
  if (n < 0) fail("readlink /proc/self/exe");
  buf[n] = '\0';
  return buf;
}

int main(int argc, char **argv) {
  if (argc >= 3 && strcmp(argv[1], "--inner-selftest") == 0) {
    return run_selftest(argv[2], argc >= 4 ? argv[3] : NULL);
  }

  const char *workspace = NULL;
  int writable = 1;
  int fail_landlock = 0;
  int fail_seccomp = 0;
  const char *selftest = NULL;
  const char *selftest_arg = NULL;
  struct path_rule rules[64];
  int nrules = 0;

  int i = 1;
  for (; i < argc; i += 1) {
    if (strcmp(argv[i], "--") == 0) {
      i += 1;
      break;
    }
    if (strcmp(argv[i], "--workspace") == 0 && i + 1 < argc) {
      workspace = argv[++i];
    } else if (strcmp(argv[i], "--access") == 0 && i + 1 < argc) {
      const char *access = argv[++i];
      writable = strcmp(access, "rw") == 0;
    } else if (strcmp(argv[i], "--ro") == 0 && i + 1 < argc) {
      if (nrules < 64) rules[nrules++] = (struct path_rule){argv[++i], 0};
    } else if (strcmp(argv[i], "--rw") == 0 && i + 1 < argc) {
      if (nrules < 64) rules[nrules++] = (struct path_rule){argv[++i], 1};
    } else if (strcmp(argv[i], "--fail") == 0 && i + 1 < argc) {
      const char *which = argv[++i];
      if (strcmp(which, "landlock") == 0) fail_landlock = 1;
      else if (strcmp(which, "seccomp") == 0) fail_seccomp = 1;
    } else if (strcmp(argv[i], "--selftest") == 0 && i + 1 < argc) {
      selftest = argv[++i];
      if (i + 1 < argc && strncmp(argv[i + 1], "--", 2) != 0) selftest_arg = argv[++i];
    } else {
      fprintf(stderr, "capsa-sandbox: unknown argument %s\n", argv[i]);
      return 2;
    }
  }
  if (workspace == NULL) fail_msg("workspace is required");

  if (prctl(PR_SET_PDEATHSIG, SIGKILL) != 0) fail("PR_SET_PDEATHSIG");

  if (nrules < 64) rules[nrules++] = (struct path_rule){workspace, writable};
  char *self = self_path();
  if (nrules < 64) rules[nrules++] = (struct path_rule){self, 0};

  apply_landlock(rules, nrules, fail_landlock);
  close_extra_fds();
  apply_seccomp(fail_seccomp);

  if (chdir(workspace) != 0) fail("chdir workspace");

  if (selftest != NULL) {
    if (setenv("CAPSA_SANDBOX_INNER", "1", 1) != 0) fail("setenv");
    char *inner_argv[] = {self, "--inner-selftest", (char *)selftest, (char *)selftest_arg, NULL};
    execv(self, inner_argv);
    fail("exec selftest");
  }

  if (i >= argc) fail_msg("command is required");

  int root = open(workspace, O_PATH | O_DIRECTORY | O_CLOEXEC);
  if (root < 0) fail("open workspace");

  if (strcmp(argv[i], "--read") == 0 && i + 1 < argc) return do_read(root, argv[i + 1]);
  if (strcmp(argv[i], "--write") == 0 && i + 1 < argc) return do_write(root, argv[i + 1]);
  if (strcmp(argv[i], "--list") == 0) return do_list(root, i + 1 < argc ? argv[i + 1] : ".");
  if (strcmp(argv[i], "--search") == 0 && i + 2 < argc) return do_search(root, argv[i + 1], argv[i + 2]);
  if (strcmp(argv[i], "--quote") == 0 && i + 3 < argc) {
    return do_quote(root, argv[i + 1], atoi(argv[i + 2]), atoi(argv[i + 3]));
  }

  close(root);
  execvp(argv[i], &argv[i]);
  fprintf(stderr, "capsa-sandbox: exec %s: %s\n", argv[i], strerror(errno));
  return 127;
}
