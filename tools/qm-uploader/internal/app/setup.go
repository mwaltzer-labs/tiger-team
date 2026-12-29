package app

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"tigerteam.gg/qm-uploader/internal/api"
	"tigerteam.gg/qm-uploader/internal/autostart"
	"tigerteam.gg/qm-uploader/internal/config"
	"tigerteam.gg/qm-uploader/internal/diagnostics"
	"tigerteam.gg/qm-uploader/internal/update"
	"tigerteam.gg/qm-uploader/internal/wow"
)

// SetupOptions are what the command line gave. Empty means "ask".
type SetupOptions struct {
	Code        string
	Relink      bool // link again in the browser, also when a token is saved
	WoWPath     string
	InstallName string
	NoStart     bool // do not register autostart or start the background copy
}

// Setup is the first run: find WoW, link once, install the addon, and start in the background.
// It is safe to run again: it only asks for what is missing.
func (a *App) Setup(ctx context.Context, in *bufio.Reader, out io.Writer, opt SetupOptions) error {
	say := func(format string, args ...any) { fmt.Fprintf(out, format+"\n", args...) }
	cfg, err := a.Store.LoadConfig()

	if err != nil && !errors.Is(err, config.ErrNotLinked) {
		return err
	}

	if opt.WoWPath != "" {
		cfg.WoWPath = ""
	}

	if cfg.WoWPath == "" || !isDir(filepath.Join(cfg.WoWPath, "Interface")) {
		path, err := a.findWoW(in, out, opt.WoWPath)

		if err != nil {
			return err
		}

		cfg.WoWPath = path
	}

	say("WoW folder: %s", cfg.WoWPath)

	if cfg.Token == "" || opt.Code != "" || opt.Relink {
		if opt.InstallName != "" {
			cfg.InstallName = opt.InstallName
		}

		if cfg.InstallName == "" {
			cfg.InstallName = defaultName()
		}

		if opt.Code != "" {
			if err := a.link(ctx, in, out, &cfg, opt.Code); err != nil {
				return err
			}
		} else if err := a.linkInBrowser(ctx, out, &cfg); err != nil {
			return err
		}
	}

	release, err := a.Store.LockInstaller(ctx)
	if err != nil {
		return err
	}
	defer release()
	if saved, err := a.Store.LoadInstaller(); err == nil && saved.WithUploader && !samePath(saved.WoWPath, cfg.WoWPath) {
		return errors.New("run qm-uploader member forget to clear private data before you change the WoW folder")
	}
	if err := a.Store.SaveConfig(cfg); err != nil {
		return err
	}

	say("Linked as %s.", cfg.Member)

	c, err := a.NewClientFor(cfg)

	if err != nil {
		return err
	}

	addonFailed := false
	latest, err := c.Latest(ctx)

	if err != nil {
		addonFailed = true
		a.RecordSyncFailure(err)
		say("Could not check the addon version now (%v). The uploader will try again in the background.", err)
	} else {
		changed, err := a.UpdateAddon(ctx, c, cfg, latest)

		switch {
		case err != nil:
			addonFailed = true
			say("The addon install did not work: %v. The uploader will try again.", err)
			a.RecordSyncFailure(err)
		case changed:
			say("Addon %s installed.", latest.Addon.Version)
		default:
			say("Addon is current.")
		}
	}

	if opt.NoStart {
		return nil
	}

	exe, err := a.Install()

	if err != nil {
		return err
	}

	if err := a.Start(exe); err != nil {
		say("The uploader is set to start at login, but did not start now: %v", err)

		return nil
	}

	if addonFailed {
		say("The uploader runs in the background and tries the addon install again.")

		return nil
	}

	message := "Done. The uploader runs in the background and starts at login."
	if saved, err := a.Store.LoadInstaller(); err == nil && !saved.WithUploader {
		message += " Run qm-uploader member enable to use your existing member link for this WoW folder."
	} else if errors.Is(err, config.ErrNoKey) {
		message += " For the calendar, work orders, and member scans, run qm-uploader member link."
	}
	say("%s", message)
	return nil
}

func isDir(p string) bool {
	info, err := os.Stat(p)

	return err == nil && info.IsDir()
}

func defaultName() string {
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

func prompt(in *bufio.Reader, out io.Writer, question string) (string, error) {
	fmt.Fprint(out, question)

	line, err := in.ReadString('\n')

	if err != nil && (line == "" || !errors.Is(err, io.EOF)) {
		return "", errors.New("no answer was given")
	}

	return strings.TrimSpace(line), nil
}

// pollEvery is the wait between two polls of a browser link. The server's limit allows this rate.
const pollEvery = 2 * time.Second

func (a *App) openURL(address string) error {
	if a.OpenURL != nil {
		return a.OpenURL(address)
	}

	return OpenBrowser(a.GOOS, address)
}

// linkInBrowser links this PC with no typing. It opens the link page, and an officer clicks
// one button there. The page can also be opened on another device, so a PC with no browser works.
func (a *App) linkInBrowser(ctx context.Context, out io.Writer, cfg *config.Config) error {
	cfg.Token = ""

	c, err := a.NewClientFor(*cfg)

	if err != nil {
		return err
	}

	started, err := c.LinkStart(ctx, cfg.InstallName)

	if err != nil {
		return fmt.Errorf("the link did not start (%w). Try again later, or use a code: get one with /officer addon link in Discord, then run qm-uploader link CODE", err)
	}

	fmt.Fprintln(out, "Your browser opens a page of tigerteam.gg. Click Link this PC.")

	if err := a.openURL(started.URL); err != nil {
		fmt.Fprintf(out, "I could not open a browser (%v). Open this address in any browser:\n  %s\n", err, started.URL)
	} else {
		fmt.Fprintf(out, "If the page did not open, use this address:\n  %s\n", started.URL)
	}

	fmt.Fprintln(out, "Waiting for you to click the button...")

	every := a.PollEvery

	if every <= 0 {
		every = pollEvery
	}

	deadline := time.Now().Add(time.Duration(started.ExpiresIn) * time.Second)
	ticker := time.NewTicker(every)

	defer ticker.Stop()

	for {
		reply, err := c.LinkPoll(ctx, started.RequestID, started.PollSecret)

		switch {
		case err == nil && reply.Status == api.LinkLinked:
			cfg.Token, cfg.Member = reply.Token, reply.Member

			return nil
		case err == nil && reply.Status == api.LinkExpired:
			return errors.New("the link request ran out of time. Run the uploader again to get a new one")
		case err != nil && api.IsPermanent(err):
			return fmt.Errorf("the link did not work (%w)", err)
		}

		// pending, or an error that can go away (network, 429, 5xx): wait and ask again until the request ends.
		if time.Now().After(deadline) {
			return errors.New("the link request ran out of time. Run the uploader again to get a new one")
		}

		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-ticker.C:
		}
	}
}

func (a *App) link(ctx context.Context, in *bufio.Reader, out io.Writer, cfg *config.Config, code string) error {
	cfg.Token = ""

	for attempt := 0; attempt < 3; attempt++ {
		if code == "" {
			var err error

			code, err = prompt(in, out, "Link code from Discord (/officer addon link): ")

			if err != nil {
				return err
			}
		}

		c, err := a.NewClientFor(*cfg)

		if err != nil {
			return err
		}

		reply, err := c.Link(ctx, code, cfg.InstallName)

		if err == nil {
			cfg.Token, cfg.Member = reply.Token, reply.Member

			return nil
		}

		fmt.Fprintf(out, "That code did not work (%v). Codes work once and last 10 minutes. Get a new one with /officer addon link.\n", err)

		code = ""
	}

	return errors.New("no valid link code was given")
}

func (a *App) findWoW(in *bufio.Reader, out io.Writer, given string) (string, error) {
	var all []wow.Install

	if given != "" {
		all = wow.Scan([]string{given})
	} else {
		pick, ok, found := wow.Detect(a.Env)

		if ok {
			return pick.Path, nil
		}

		if a.Env.ChooseFolder != nil {
			path, err := wow.Choose(a.Env)

			if err != nil {
				return "", fmt.Errorf("%w. Open the uploader again and choose your World of Warcraft folder", err)
			}

			return path, nil
		}

		all = found
	}

	for attempt := 0; attempt < 3; attempt++ {
		choices := wow.Choices(all)

		if given != "" && len(choices) == 1 {
			return choices[0].Path, nil
		}

		if len(choices) == 0 {
			fmt.Fprintln(out, "I did not find the WoW Forever beta client.")
		} else {
			fmt.Fprintln(out, "I found these game folders. Pick one:")

			for i, c := range choices {
				fmt.Fprintf(out, "  %d. %s\n", i+1, c.Path)
			}
		}

		if a.Env.ChooseFolder != nil {
			return "", errors.New("run qm-uploader --wow FOLDER with the path to one WoW Forever client")
		}
		answer, err := prompt(in, out, "Type the number, or paste the path of your World of Warcraft folder: ")

		if err != nil {
			return "", err
		}

		if n, err := strconv.Atoi(answer); err == nil && n >= 1 && n <= len(choices) {
			return choices[n-1].Path, nil
		}

		answer = strings.Trim(answer, `"' `)
		all = wow.Scan([]string{answer})

		if len(wow.Choices(all)) == 1 {
			return wow.Choices(all)[0].Path, nil
		}

		given = answer
	}

	return "", errors.New("no WoW folder was chosen")
}

// StablePath is where the uploader keeps its own copy, so the autostart entry
// does not point into a Downloads folder.
func (a *App) StablePath() string {
	name := "qm-uploader"

	if a.GOOS == "windows" {
		name += ".exe"
	}

	return filepath.Join(a.Store.Dir, name)
}

func (a *App) autostartTarget() autostart.Target {
	return autostart.Target{GOOS: a.GOOS, Home: a.Env.Home, Getenv: a.Env.Getenv, Launchctl: a.Launchctl}
}

// MigrateNames gives a start at login from an older version the name that people see now. It adds no
// entry. An error goes to the log and never stops the caller.
func (a *App) MigrateNames() {
	if a.Env.Getenv == nil || a.Store == nil {
		return
	}

	if _, err := autostart.Migrate(a.autostartTarget(), a.StablePath()); err != nil && a.Log != nil {
		a.Log.Printf("could not rename the start at login: %v", err)
	}
}

// Install copies the program to its stable place and registers the start at login.
// It returns the path of the installed program.
func (a *App) Install() (string, error) {
	stable := a.StablePath()

	if !samePath(stable, a.Exe) {
		data, err := os.ReadFile(a.Exe)

		if err != nil {
			return "", err
		}

		if _, err := os.Stat(stable); err == nil {
			err = update.ReplaceBinary(stable, data)

			if err != nil {
				return "", fmt.Errorf("the installed copy cannot be replaced (stop it with qm-uploader uninstall first): %w", err)
			}
		} else if err := os.WriteFile(stable, data, 0o755); err != nil {
			return "", err
		}
	}

	if err := autostart.Install(a.autostartTarget(), stable); err != nil {
		return "", err
	}

	a.Log.Printf("autostart installed")

	return stable, nil
}

// Uninstall removes the start at login and asks a running copy to stop.
func (a *App) Uninstall(forget bool) error {
	return a.uninstall(forget, Control(lockAddr))
}

func (a *App) uninstall(forget bool, control Control) error {
	err := autostart.Uninstall(a.autostartTarget())

	control.Stop()

	if forget {
		for _, name := range []string{"config.json", "state.json", config.OfficerNotice, diagnostics.SentFile} {
			if rmErr := os.Remove(filepath.Join(a.Store.Dir, name)); rmErr != nil && !errors.Is(rmErr, os.ErrNotExist) {
				err = errors.Join(err, rmErr)
			}
		}
	}

	return err
}

func samePath(a, b string) bool {
	x, err1 := os.Stat(a)
	y, err2 := os.Stat(b)

	return err1 == nil && err2 == nil && os.SameFile(x, y)
}

// Start starts the uploader and checks that it answers. On a Mac, launchd starts it from the saved agent.
func (a *App) Start(exe string) error {
	if a.GOOS == "darwin" {
		if err := autostart.Load(a.autostartTarget()); err != nil {
			return err
		}
	} else if err := a.StartBackground(exe); err != nil {
		return err
	}

	return a.waitForUploader()
}

func (a *App) waitForUploader() error {
	answers := a.Answers

	if answers == nil {
		answers = Running
	}

	for i := 0; i < 50; i++ {
		if answers() {
			return nil
		}

		time.Sleep(100 * time.Millisecond)
	}

	return errors.New("the uploader did not answer")
}

// Relaunch starts the program again after an update. On a Mac, launchd starts the new copy, so it stays supervised.
func (a *App) Relaunch(exe string) error {
	var err error
	if a.GOOS == "darwin" {
		err = autostart.Restart(a.autostartTarget())
	} else {
		err = a.StartBackground(exe)
	}
	if err == nil {
		err = a.waitForUploader()
	}
	if err != nil {
		const notice = "The uploader did not restart after the update. Run qm-uploader install."
		a.recordFailure(errors.New(notice), notice)
	}
	return err
}

// StartBackground starts `exe run --background` detached from this window.
func (a *App) StartBackground(exe string) error {
	if Running() {
		return nil
	}

	return StartBackground(exe)
}

func backgroundCommand(exe string) *exec.Cmd {
	cmd := exec.Command(exe, "run", "--background")
	detach(cmd)
	return cmd
}

// StartBackground starts the supplied program with its background command.
func StartBackground(exe string) error {
	cmd := backgroundCommand(exe)

	if err := cmd.Start(); err != nil {
		return err
	}

	return cmd.Process.Release()
}
