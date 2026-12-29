// Command qm-uploader links a loot master's PC to the Tiger Team bot. It sends the
// Tiger Team addon's records, writes the downloaded state for the addon, and
// keeps the addon and itself up to date.
package main

import (
	"bufio"
	"bytes"
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"os/signal"
	"runtime"
	"slices"
	"strings"
	"syscall"
	"time"

	"tigerteam.gg/qm-uploader/internal/api"
	"tigerteam.gg/qm-uploader/internal/app"
	"tigerteam.gg/qm-uploader/internal/config"
	"tigerteam.gg/qm-uploader/internal/installer"
	"tigerteam.gg/qm-uploader/internal/shortcut"
	"tigerteam.gg/qm-uploader/internal/version"
	"tigerteam.gg/qm-uploader/internal/wow"
)

const usage = `Tiger Team uploader

  qm-uploader               first-time setup (finds WoW, opens your browser to link this PC)
  qm-uploader link          link this PC again in the browser
  qm-uploader link CODE     link with a code from /officer addon link (a PC with no browser)
                            (all of these accept --wow FOLDER and --name PCNAME)
  qm-uploader status        show the link, the versions, the last sync and the last error
  qm-uploader member link   link member sync in the browser
  qm-uploader member enable use the installer link for the same WoW folder
  qm-uploader member forget revoke the member key and clear private member data
  qm-uploader orders bind INSTALL_ID
  qm-uploader orders export-string
  qm-uploader sync          sync officer and linked member data now
  qm-uploader legendary-import --raid N --saved-file PATH
                            import one raid from another officer's saved file
  qm-uploader run           run in the foreground (the autostart entry does this)
  qm-uploader install       start at login (per user) and start now
  qm-uploader uninstall     stop, and remove the start at login (--forget also deletes the link)
  qm-uploader version
`

func main() {
	os.Exit(realMain(os.Args[1:]))
}

func newApp() (*app.App, error) {
	dir, err := config.Dir()

	if err != nil {
		return nil, err
	}

	store, err := config.Open(dir)

	if err != nil {
		return nil, err
	}

	exe, err := os.Executable()

	if err != nil {
		return nil, err
	}

	home, _ := os.UserHomeDir()

	a := &app.App{
		Store: store, Log: store.NewLog(), Version: version.Version, GOOS: runtime.GOOS, GOARCH: runtime.GOARCH, Exe: exe,
		Env: wow.Env{GOOS: runtime.GOOS, Home: home, Getenv: os.Getenv, DriveExists: driveExists, ChooseFolder: wow.DesktopPicker()},
	}
	a.MemberPass = memberInstaller(a).UploaderPass()
	return a, nil
}

func memberInstaller(a *app.App) *installer.Installer {
	return &installer.Installer{
		Env: a.Env, Store: a.Store, Out: os.Stdout,
		Shortcut: shortcut.Target{GOOS: a.GOOS, Home: a.Env.Home, Getenv: a.Env.Getenv},
		OpenURL:  func(address string) error { return app.OpenBrowser(a.GOOS, address) },
		NewClient: func(key string) (*api.Client, error) {
			return api.New(config.DefaultAPIBase, key, "qm-uploader/"+a.Version)
		},
	}
}

func driveExists(root string) bool {
	_, err := os.Stat(root)

	return err == nil
}

func setupArgs(args []string) (string, app.SetupOptions, error) {
	var opt app.SetupOptions
	cmd := ""
	if len(args) == 0 {
		return cmd, opt, nil
	}
	first, _, _ := strings.Cut(args[0], "=")
	if first != "--wow" && first != "--name" {
		cmd, args = args[0], args[1:]
		if cmd != "link" && cmd != "setup" {
			return cmd, opt, nil
		}
	}
	opt.Relink = cmd == "link"
	flags := flag.NewFlagSet("setup", flag.ContinueOnError)
	flags.SetOutput(io.Discard)
	flags.StringVar(&opt.WoWPath, "wow", "", "")
	flags.StringVar(&opt.InstallName, "name", "", "")
	if err := flags.Parse(args); err != nil {
		return cmd, opt, err
	}
	if opt.Relink && flags.NArg() > 0 {
		opt.Code = flags.Arg(0)
		if err := flags.Parse(flags.Args()[1:]); err != nil {
			return cmd, opt, err
		}
	}
	if flags.NArg() != 0 {
		return cmd, opt, errors.New("unexpected setup argument")
	}
	return cmd, opt, nil
}

func realMain(args []string) int {
	cmd, opt, parseErr := setupArgs(args)
	if parseErr != nil {
		fmt.Fprint(os.Stderr, usage)
		return 2
	}
	switch cmd {
	case "version", "--version", "-v":
		fmt.Println(version.Version)

		return 0
	case "help", "--help", "-h":
		fmt.Print(usage)

		return 0
	}

	a, err := newApp()

	if err != nil {
		fmt.Fprintln(os.Stderr, "Cannot start:", err)

		if exe, _ := os.Executable(); app.InMacApp(runtime.GOOS, exe) {
			app.ShowMacWindow(app.MacResult("", err))
		}

		return 1
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	switch cmd {
	case "", "setup", "link":
		return interactive(ctx, a, opt, cmd == "")
	case "status":
		a.Status(os.Stdout, app.Running())
		if saved, err := a.Store.LoadInstaller(); err == nil && saved.WithUploader {
			memberInstaller(a).Status()
		} else {
			fmt.Println("To add member sync, run qm-uploader member link.")
		}
		return 0
	case "member":
		if len(args) != 2 {
			break
		}
		message := "Member settings saved. Run qm-uploader status to check sync."
		if args[1] == "forget" {
			message = "Member sync removed."
		}
		return report(memberCommand(ctx, a, args[1]), message)
	case "orders":
		cfg, cfgErr := a.Store.LoadConfig()
		saved, keyErr := a.Store.LoadInstaller()
		if cfgErr != nil || keyErr != nil || !saved.WithUploader {
			return report(errors.New("run qm-uploader member link first"), "")
		}
		i := memberInstaller(a)
		i.WoWPath = cfg.WoWPath
		if err := i.CheckUploaderFolder(saved); err != nil {
			return report(err, "")
		}
		if len(args) == 3 && args[1] == "bind" {
			err = i.BindOrders(ctx, args[2])
		} else if len(args) == 2 && args[1] == "export-string" {
			err = i.ExportOrders()
		} else {
			break
		}
		if err != nil {
			fmt.Fprintln(os.Stderr, err)
			return 1
		}
		return 0
	case "sync":
		return syncOnce(ctx, a)
	case "legendary-import":
		return importLegendary(ctx, a, args[1:], os.Stdout)
	case "run":
		return run(ctx, a, slices.Contains(args[1:], "--background"))
	case "install":
		exe, err := a.Install()

		if err == nil {
			err = a.Start(exe)
		}

		return report(err, "The uploader starts at login and runs now.")
	case "uninstall":
		forget := slices.Contains(args[1:], "--forget")
		if forget {
			if err := memberCommand(ctx, a, "forget"); err != nil {
				return report(err, "")
			}
		}
		return report(a.Uninstall(forget), "Stopped, and removed from the start at login.")
	}

	fmt.Fprint(os.Stderr, usage)

	return 2
}

func importLegendary(ctx context.Context, a *app.App, args []string, out io.Writer) int {
	flags := flag.NewFlagSet("legendary-import", flag.ContinueOnError)
	raid := flags.Int64("raid", 0, "Raid ID")
	savedFile := flags.String("saved-file", "", "Path to TigerQuartermaster.lua")
	if err := flags.Parse(args); err != nil {
		return 2
	}
	if *raid < 1 || *raid > 2_000_000_000 || *savedFile == "" || flags.NArg() != 0 {
		fmt.Fprintln(os.Stderr, "Use qm-uploader legendary-import --raid N --saved-file PATH.")
		return 2
	}
	result, err := a.ImportLegendaryRaid(ctx, *raid, *savedFile)
	if err == nil || result.Stored > 0 || result.Rejected > 0 || result.Ambiguous > 0 {
		fmt.Fprintf(out, "Raid %d. Stored %d. Refused %d.\n", *raid, result.Stored, result.Rejected)
		if result.Ambiguous > 0 {
			fmt.Fprintf(out, "Held %d for review.\n", result.Ambiguous)
		}
	}
	if err != nil {
		fmt.Fprintln(os.Stderr, "Import failed:", err)
		return 1
	}
	return 0
}

func report(err error, ok string) int {
	if err != nil {
		fmt.Fprintln(os.Stderr, "Error:", err)

		return 1
	}

	fmt.Println(ok)

	return 0
}

func interactive(ctx context.Context, a *app.App, opt app.SetupOptions, pause bool) int {
	in := bufio.NewReader(os.Stdin)

	var printed bytes.Buffer

	if app.InMacApp(runtime.GOOS, a.Exe) {
		a.OpenURL = app.OpenMacBrowser
	}

	err := a.Setup(ctx, in, io.MultiWriter(os.Stdout, &printed), opt)

	if err != nil {
		fmt.Fprintln(os.Stderr, "Error:", err)
	}

	if app.InMacApp(runtime.GOOS, a.Exe) {
		app.ShowMacWindow(app.MacResult(printed.String(), err))
	}

	if pause && runtime.GOOS == "windows" {
		fmt.Print("Press Enter to close this window. ")
		_, _ = in.ReadString('\n')
	}

	if err != nil {
		return 1
	}

	return 0
}

func memberCommand(ctx context.Context, a *app.App, command string) error {
	i := memberInstaller(a)
	switch command {
	case "forget":
		release, err := i.Lock(ctx)
		if err != nil {
			return err
		}
		defer release()
		saved, err := i.Store.LoadInstaller()
		if errors.Is(err, config.ErrNoKey) || (err == nil && !saved.WithUploader) {
			return nil
		}
		if err != nil {
			return err
		}
		return i.Forget(ctx)
	case "link", "enable":
		return i.LinkUploader(ctx, command == "enable")
	}
	return errors.New("use qm-uploader member link, enable or forget")
}

func syncOnce(ctx context.Context, a *app.App) int {
	release, err := a.Store.LockInstaller(ctx)
	if err != nil {
		return report(err, "")
	}
	defer release()
	cfg, err := a.Store.LoadConfig()

	if err != nil {
		fmt.Fprintln(os.Stderr, "Not linked yet. Run qm-uploader first.")

		return 1
	}

	c, err := a.NewClientFor(cfg)

	if err == nil {
		var sent int

		sent, err = a.SyncFiles(ctx, c, cfg, wow.SavedVariablesFiles(cfg.WoWPath))

		if err == nil {
			if ledgerErr := a.SyncLedger(ctx, c, cfg); ledgerErr != nil {
				fmt.Fprintln(os.Stderr, "Loot lists:", ledgerErr)
			}

			a.MarkSynced(sent, nil)
			fmt.Printf("Officer sync complete. %d events sent.\n", sent)
		}
	}
	if err != nil {
		a.RecordSyncFailure(err)
		if api.IsRevoked(err) {
			fmt.Fprintln(os.Stderr, "Run qm-uploader link to link this PC again.")
		}
	}
	memberErr := memberInstaller(a).SyncUploaderLocked(ctx, cfg.WoWPath)
	if err == nil && memberErr == nil {
		return 0
	}
	err = errors.Join(err, memberErr)
	fmt.Fprintln(os.Stderr, "Error:", err)

	return 1
}

func run(ctx context.Context, a *app.App, background bool) int {
	if background {
		app.HideConsole()
	}

	lock, ok := app.Acquire(8 * time.Second)

	if !ok {
		a.Log.Printf("another uploader is running; this one exits")

		return 0
	}

	ctx, cancel := context.WithCancel(ctx)
	defer cancel()

	go func() {
		select {
		case <-lock.Quit:
			cancel()
		case <-ctx.Done():
		}
	}()

	a.Log.Printf("uploader %s started", a.Version)

	err := a.Run(ctx)

	lock.Release()

	if errors.Is(err, app.ErrRestart) {
		if err := a.Relaunch(a.Exe); err != nil {
			a.Log.Printf("restart after update failed: %v", err)

			return 1
		}
	}

	a.Log.Printf("uploader stopped")

	return 0
}
