package main

import (
	"context"
	"fmt"
	"os"
	"os/signal"
	"syscall"

	"github.com/Tiger-zero/New_Level/server"
)

func main() {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	if err := server.Run(ctx, os.Args[1:], frontend()); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
