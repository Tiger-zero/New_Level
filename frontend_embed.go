//go:build production

package main

import (
	"embed"
	"io/fs"
)

//go:embed all:dist
var bundle embed.FS

func frontend() fs.FS {
	ui, err := fs.Sub(bundle, "dist")
	if err != nil {
		panic(err)
	}
	return ui
}
