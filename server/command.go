package server

import (
	"context"
	"errors"
	"fmt"
	"golang.org/x/sys/unix"
	"golang.org/x/term"
	"io"
	"io/fs"
	"net"
	"net/http"
	"os"
	"strconv"
	"strings"
	"time"
)

func readPassword() (string, error) {
	fd := int(os.Stdin.Fd())
	if !term.IsTerminal(fd) {
		b, err := io.ReadAll(io.LimitReader(os.Stdin, 8193))
		if len(b) > 8192 {
			return "", errors.New("密码过长")
		}
		return strings.TrimSuffix(strings.TrimSuffix(string(b), "\n"), "\r"), err
	}
	read := func(prompt string) (string, error) {
		fmt.Fprint(os.Stderr, prompt)
		p, err := term.ReadPassword(fd)
		fmt.Fprintln(os.Stderr)
		return string(p), err
	}
	p, err := read("管理员密码（至少 12 个字符）：")
	if err != nil {
		return "", err
	}
	confirm, err := read("再次输入：")
	if err != nil {
		return "", err
	}
	if p != confirm {
		return "", errors.New("两次密码不一致")
	}
	return p, nil
}

func checkDirectory(dir string) error {
	info, err := os.Lstat(dir)
	if err != nil || !info.IsDir() || unix.Access(dir, unix.R_OK|unix.W_OK|unix.X_OK) != nil {
		return fmt.Errorf("%s 不可读写，请核对挂载目录和 UID:GID %d:%d 的权限", dir, os.Geteuid(), os.Getegid())
	}
	return nil
}

// Run dispatches both the HTTP server and container management commands.
func Run(ctx context.Context, args []string, web fs.FS) error {
	if len(args) == 0 {
		args = []string{"serve"}
	}
	assets, backups := env("ASSET_DIR", assetMount), env("BACKUP_DIR", backupMount)
	if err := startAsApp(args[0], assets, backups); err != nil {
		return err
	}
	switch args[0] {
	case "health":
		client := http.Client{Timeout: 4 * time.Second}
		res, err := client.Get("http://" + net.JoinHostPort("127.0.0.1", env("PORT", "8923")) + "/api/health")
		if err != nil {
			return err
		}
		res.Body.Close()
		if res.StatusCode != 200 {
			return errors.New("健康检查失败")
		}
		return nil
	case "verify":
		return (&App{backupDir: backups}).backupCommand(ctx, args)
	case "validate-doc":
		data, err := io.ReadAll(io.LimitReader(os.Stdin, 16<<20+1))
		if err != nil {
			return err
		}
		if len(data) > 16<<20 {
			return fail(413, "正文过长")
		}
		return (&App{}).validateDoc(data)
	case "init", "serve", "reindex", "backup", "restore", "backup-due":
	default:
		return errors.New("用法：thinkflow [serve | init 用户名 | reindex | backup | verify 备份ID | restore 备份ID]")
	}
	dsn, err := databaseDSN()
	if err != nil {
		return err
	}
	a, err := newApp(ctx, dsn)
	if err != nil {
		return err
	}
	defer a.db.Close()
	a.assetDir, a.backupDir = assets, backups
	switch args[0] {
	case "backup", "backup-due", "restore":
		return a.backupCommand(ctx, args)
	}
	if err = a.migrate(ctx); err != nil {
		return err
	}
	switch args[0] {
	case "init":
		if len(args) != 2 {
			return errors.New("用法：thinkflow init 用户名")
		}
		password, err := readPassword()
		if err != nil {
			return err
		}
		if err = a.createAdmin(ctx, credentials{Username: args[1], Password: password}, true); err != nil {
			return err
		}
		fmt.Println("管理员账号已创建")
		return nil
	case "reindex":
		count, err := a.reindex(ctx)
		if err != nil {
			return err
		}
		fmt.Println("已重建页数", count)
		return nil
	}
	if value := os.Getenv("MAX_UPLOAD_BYTES"); value != "" {
		a.maxUpload, err = strconv.ParseInt(value, 10, 60)
		if err != nil || a.maxUpload <= 0 {
			return errors.New("MAX_UPLOAD_BYTES 必须为正整数")
		}
	}
	return a.serve(ctx, web)
}
