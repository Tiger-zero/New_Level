//go:build !production

package main

import (
	"io/fs"
	"os"
)

func frontend() fs.FS { return os.DirFS("dist") }
