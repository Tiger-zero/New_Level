package server

import (
	"errors"
	"fmt"
	"io"
	"os"
	"strconv"
	"syscall"

	"golang.org/x/sys/unix"
)

const (
	assetMount  = "/data/assets"
	backupMount = "/backups"
	// The PostgreSQL companion installs db-password as postgres:1000, mode 0440.
	credentialGroup = 1000
	adminPassword   = "/run/doc-auth/admin-password"
)

func appID(key string, fallback int) (int, error) {
	value, set := os.LookupEnv(key)
	if !set {
		return fallback, nil
	}
	id, err := strconv.ParseUint(value, 10, 31)
	if err != nil || id == 0 {
		return 0, fmt.Errorf("%s 必须是 1 到 2147483647 之间的整数，不能使用 root", key)
	}
	return int(id), nil
}

// Bind mounts created by Docker start out root-owned. Never recursively chown,
// follow a symlink, or change the permissions on user-managed data.
func prepareMount(dir string, uid, gid int) error {
	var st unix.Stat_t
	if err := unix.Lstat(dir, &st); err != nil {
		return err
	}
	if st.Mode&unix.S_IFMT != unix.S_IFDIR {
		return errors.New("挂载点必须是目录，不能是符号链接")
	}
	if st.Uid != 0 {
		return nil
	}
	fd, err := unix.Open(dir, unix.O_RDONLY|unix.O_DIRECTORY|unix.O_NOFOLLOW|unix.O_CLOEXEC, 0)
	if err != nil {
		return err
	}
	f := os.NewFile(uintptr(fd), dir)
	defer f.Close()
	var opened unix.Stat_t
	if err := unix.Fstat(fd, &opened); err != nil {
		return err
	}
	if opened.Dev != st.Dev || opened.Ino != st.Ino || opened.Uid != 0 {
		return errors.New("挂载目录已更改")
	}
	if _, err := f.Readdirnames(1); err != io.EOF {
		return err // A nonempty directory is checked later as the app user.
	}
	// Do this while still the owner. The container does not need CAP_FOWNER.
	if err := f.Chmod(0700); err != nil {
		return err
	}
	return f.Chown(uid, gid)
}

func dropPrivileges(uid, gid int) error {
	var groups []int
	if gid != credentialGroup {
		groups = []int{credentialGroup}
	}
	// syscall.Setgroups (unlike a raw setgroups syscall) updates all Go threads.
	if err := syscall.Setgroups(groups); err != nil {
		return err
	}
	if err := syscall.Setgid(gid); err != nil {
		return err
	}
	return syscall.Setuid(uid)
}

// Run before opening the database, processing CLI input or serving HTTP.
// Named volumes and the default image already use a non-root account.
func startAsApp(command, assets, backups string) error {
	uid, err := appID("PUID", 1000)
	if err != nil {
		return err
	}
	gid, err := appID("PGID", 1000)
	if err != nil {
		return err
	}
	var writable []string
	switch command {
	case "serve", "backup", "backup-due":
		writable = []string{assets, backups}
	case "restore":
		writable = []string{assets} // The backup source can be mounted read-only.
	}

	if os.Geteuid() == 0 {
		var st unix.Stat_t
		if err := unix.Stat(adminPassword, &st); err == nil {
			if int(st.Uid) == uid {
				return errors.New("PUID 不得与 PostgreSQL 管理员密钥的文件所有者相同")
			}
		} else if !os.IsNotExist(err) {
			return fmt.Errorf("检查 db-auth 目录失败: %w", err)
		}
		for _, dir := range writable {
			// Only prepare the image's fixed mount points, never arbitrary env paths.
			if dir == assetMount || dir == backupMount {
				if err := prepareMount(dir, uid, gid); err != nil {
					return fmt.Errorf("准备 %s 失败，请检查挂载权限和 PUID/PGID: %w", dir, err)
				}
			}
		}
		if err := dropPrivileges(uid, gid); err != nil {
			return fmt.Errorf("无法切换到应用账号 %d:%d: %w", uid, gid, err)
		}
	} else if (os.Getenv("PUID") != "" && uid != os.Geteuid()) || (os.Getenv("PGID") != "" && gid != os.Getegid()) {
		return errors.New("PUID/PGID 与当前非 root 账号不一致，请检查容器的用户设置")
	}
	if os.Geteuid() == 0 || unix.Access(adminPassword, unix.R_OK) == nil {
		return errors.New("应用账号权限过高，请检查 PUID/PGID 和 db-auth 目录权限")
	}
	for _, dir := range writable {
		if err := checkDirectory(dir); err != nil {
			return err
		}
	}
	return nil
}
