// Package migrations contains the ordered SQL schema embedded in the executable.
package migrations

import "embed"

//go:embed *.sql
var SQL embed.FS
