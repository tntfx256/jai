/* macOS exclusive rename. Node's rename would silently replace the destination. */
#define _DARWIN_C_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <inttypes.h>
#include <stdio.h>
#include <stdlib.h>
#include <sys/stat.h>
#include <unistd.h>

int main(int argc, char **argv) {
  if (argc != 7) return 1;
  int root = open(argv[1], O_RDONLY | O_DIRECTORY | O_NOFOLLOW_ANY);
  struct stat rs, src;
  if (root < 0 || fstat(root, &rs) ||
      (uintmax_t)rs.st_ino != strtoumax(argv[4], NULL, 10) ||
      (uintmax_t)rs.st_dev != strtoumax(argv[5], NULL, 10) ||
      fstatat(root, argv[2], &src, AT_SYMLINK_NOFOLLOW) ||
      (uintmax_t)src.st_ino != strtoumax(argv[6], NULL, 10) || src.st_dev != rs.st_dev)
    return 3;
  if (renameatx_np(root, argv[2], root, argv[3],
                   RENAME_EXCL | RENAME_NOFOLLOW_ANY | RENAME_RESOLVE_BENEATH) == 0)
    return 0;
  if (errno == EEXIST || errno == ENOTEMPTY) return 2;
  if (errno == ENOENT || errno == ENOTDIR || errno == ELOOP) return 3;
  perror("rename");
  return 1;
}
