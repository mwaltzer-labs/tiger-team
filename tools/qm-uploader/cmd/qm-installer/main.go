// Command qm-installer installs the addon and syncs guild craft data.
package main

import (
	"bufio"
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/signal"
	"runtime"
	"slices"
	"strings"
	"syscall"

	"tigerteam.gg/qm-uploader/internal/api"
	"tigerteam.gg/qm-uploader/internal/app"
	"tigerteam.gg/qm-uploader/internal/config"
	"tigerteam.gg/qm-uploader/internal/installer"
	"tigerteam.gg/qm-uploader/internal/shortcut"
	"tigerteam.gg/qm-uploader/internal/version"
	"tigerteam.gg/qm-uploader/internal/wow"
)

const usage = `Tiger Team installer

  qm-installer              Install the addon, or update and sync it.
  qm-installer install      Link this PC and start the craft watcher.
  qm-installer update       Update the addon and start the craft watcher.
  qm-installer run          Watch for changes in the foreground.
  qm-installer run --background
                            Watch for changes without a console.
  qm-installer sync         Refresh member data now.
  qm-installer status       Show the watcher, last sync, and retry status.
  qm-installer orders bind INSTALL_ID
                            Bind the work order import to one account save and print the pairing text.
  qm-installer orders export-string
                            Print the bound work order results for the game.
  qm-installer stop         Stop the watcher and remove startup at login.
  qm-installer uninstall    Do the same as stop.
  qm-installer forget       Revoke the key and remove this PC's installer files.
  qm-installer --wow FOLDER Select a WoW folder.
  qm-installer version
`

func main() {
	os.Exit(realMain(os.Args[1:]))
}

// positional returns the words that are not flags and not the value of --wow.
func positional(args []string) []string {
	var words []string
	for i := 0; i < len(args); i++ {
		switch {
		case args[i] == "--wow":
			i++ // the folder is the value of the flag, not a command
		case !strings.HasPrefix(args[i], "-"):
			words = append(words, args[i])
		}
	}

	return words
}

// command is the first positional word, or "" for a plain run.
func command(args []string) string {
	if words := positional(args); len(words) != 0 {
		return words[0]
	}

	return ""
}

func realMain(args []string) int {
	folder, err := wowFolder(args)
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		return 2
	}

	for _, a := range args {
		switch a {
		case "version", "--version", "-v":
			fmt.Println(version.Version)

			return 0
		case "help", "--help", "-h":
			fmt.Print(usage)

			return 0
		}
	}

	name := command(args)

	switch name {
	case "", "update", "install", "forget", "run", "sync", "status", "stop", "uninstall", "orders":
	default:
		fmt.Fprintf(os.Stderr, "I do not know %q.\n\n%s", name, usage)

		return 2
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	i := newInstaller(folder)
	if name == "run" && slices.Contains(args, "--background") {
		app.HideConsole()
	}
	var printed bytes.Buffer
	inMacApp := app.InMacApp(runtime.GOOS, i.Exe) || slices.Contains(args, "--window")

	if inMacApp {
		i.Out = io.MultiWriter(os.Stdout, &printed)
		i.OpenURL = app.OpenMacBrowser
	}

	err = execute(ctx, i, name, args)
	code := 0

	if err != nil {
		fmt.Fprintln(os.Stderr, "Error:", err)
		code = 1
	}

	if inMacApp {
		app.ShowMacWindow(app.MacResult(printed.String(), err))
	}

	// A double-clicked program closes its window when it exits; keep it open to be read. The shortcut asks for it with --pause.
	if (name == "" || name == "install" || name == "update") && (runtime.GOOS == "windows" || slices.Contains(args, "--pause")) {
		fmt.Print("Press Enter to close this window.")
		_, _ = bufio.NewReader(os.Stdin).ReadString('\n')
	}

	return code
}

func execute(ctx context.Context, i *installer.Installer, name string, args []string) error {
	switch name {
	case "run":
		return i.Watch(ctx)
	case "sync":
		if err := i.Sync(ctx); err != nil {
			return err
		}
		fmt.Fprintln(i.Out, "Member sync complete.")
		return nil
	case "status":
		i.Status()
		return nil
	case "orders":
		return ordersCommand(ctx, i, positional(args)[1:])
	}

	release, err := i.Lock(ctx)
	if err != nil {
		return err
	}
	defer release()

	switch name {
	case "stop", "uninstall":
		if err := i.Stop(ctx); err != nil {
			return err
		}
		fmt.Fprintln(i.Out, "Stopped the craft watcher and removed startup at login.")
		return nil
	case "forget":
		if err := i.Forget(ctx); err != nil {
			return err
		}
		fmt.Fprintln(i.Out, "Removed the saved key and installer files. The addon stays in your WoW folder.")
		return nil
	}

	if saved, err := i.Store.LoadInstaller(); err == nil && saved.WithUploader && name != "install" {
		return errors.New("run qm-uploader sync to update member data. Run qm-installer install to use a separate watcher again")
	}

	var outcome installer.Outcome
	switch name {
	case "install":
		outcome, err = i.Install(ctx)
	default:
		outcome, err = i.Run(ctx)
	}
	return finish(ctx, i, name, outcome, err)
}

func finish(ctx context.Context, i *installer.Installer, name string, outcome installer.Outcome, err error) error {
	var addonErr error

	if err != nil {
		if !outcome.KeySaved {
			return err
		}

		addonErr = err
	}

	var syncErr error
	if name == "" && !outcome.Installed && addonErr == nil {
		syncErr = i.SyncLocked(ctx)
	}
	registration, start := i.EnsureWatcher(ctx, outcome.Restart || outcome.KeySaved || name == "install")
	if registration != nil {
		fmt.Fprintf(i.Out, "Could not set the craft watcher to start at login (%v).\n", registration)
	}
	switch {
	case start != nil:
	case addonErr != nil:
		fmt.Fprintf(i.Out, "The addon install did not work: %v. The watcher is set up and tries again soon.\n", addonErr)
	default:
		fmt.Fprintln(i.Out, finalLine(outcome))
	}
	return errors.Join(addonErr, syncErr, start)
}

// ordersCommand runs one manual work order import command.
func ordersCommand(ctx context.Context, i *installer.Installer, words []string) error {
	switch {
	case len(words) == 2 && words[0] == "bind":
		return i.BindOrders(ctx, words[1])
	case len(words) == 1 && words[0] == "export-string":
		return i.ExportOrders()
	}

	return fmt.Errorf("I do not know the work order command %q.\n\n%s", strings.Join(words, " "), usage)
}

// finalLine is the one line that ends a run.
func finalLine(o installer.Outcome) string {
	switch {
	case o.Installed:
		return fmt.Sprintf("Installed v%s.", o.Version)
	case o.Changed:
		return fmt.Sprintf("Updated to v%s.", o.Version)
	default:
		return fmt.Sprintf("Already up to date (v%s).", o.Version)
	}
}

func newInstaller(folder string) *installer.Installer {
	home, _ := os.UserHomeDir()
	exe, _ := os.Executable()

	choose := wow.DesktopPicker()
	if choose == nil {
		choose = func() (string, error) { return askForFolder(os.Stdin, os.Stdout) }
	}

	i := &installer.Installer{
		Env:         wow.Env{GOOS: runtime.GOOS, Home: home, Getenv: os.Getenv, DriveExists: driveExists, ChooseFolder: choose},
		InstallName: installName(),
		WoWPath:     folder,
		NewClient: func(token string) (*api.Client, error) {
			return api.New(config.DefaultAPIBase, token, "qm-installer/"+version.Version)
		},
		OpenURL:  func(address string) error { return app.OpenBrowser(runtime.GOOS, address) },
		Out:      os.Stdout,
		Shortcut: shortcut.Target{GOOS: runtime.GOOS, Home: home, Getenv: os.Getenv},
		Exe:      exe,
		Version:  version.Version,
		Platform: runtime.GOOS + "-" + runtime.GOARCH,
	}

	if dir, err := config.Dir(); err == nil {
		i.Store = &config.Store{Dir: dir}
	}

	return i
}

// askForFolder asks in the window of the program. A folder that is dropped on the window types its path, often in quotes.
func askForFolder(in io.Reader, out io.Writer) (string, error) {
	fmt.Fprint(out, "I did not find WoW Forever. Drag your World of Warcraft folder onto this window, then press Enter: ")
	line, err := bufio.NewReader(in).ReadString('\n')

	if folder := strings.Trim(line, "\"' \r\n"); folder != "" {
		return folder, nil
	}

	return "", errors.Join(errors.New("no folder was given"), err)
}

func driveExists(root string) bool {
	_, err := os.Stat(root)

	return err == nil
}

// installName is the computer name that the install page shows.
func installName() string {
	host, _ := os.Hostname()
	host = strings.TrimSpace(host)

	if host == "" {
		host = "PC"
	}

	if len(host) > 60 {
		host = host[:60]
	}

	return host
}

func wowFolder(args []string) (string, error) {
	var folder string
	for i := 0; i < len(args); i++ {
		arg := args[i]
		value, inline := strings.CutPrefix(arg, "--wow=")
		switch arg {
		case "--background", "--window", "--pause", "--version", "-v", "--help", "-h":
			continue
		case "--wow":
			i++
			if i < len(args) {
				value = args[i]
			}
		default:
			if !strings.HasPrefix(arg, "-") {
				continue
			}
			if !inline {
				return "", fmt.Errorf("unknown flag %q", arg)
			}
		}
		if strings.TrimSpace(value) == "" || strings.HasPrefix(value, "-") {
			return "", errors.New("--wow needs a folder")
		}
		if folder == "" {
			folder = value
		}
	}
	return folder, nil
}
