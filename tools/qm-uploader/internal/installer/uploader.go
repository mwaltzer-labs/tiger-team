package installer

import (
	"context"
	"errors"
	"time"

	"tigerteam.gg/qm-uploader/internal/config"
)

var errUploaderOwnsSync = errors.New("the uploader runs member sync. Run qm-uploader sync or qm-uploader member link")

// The browser can wait for ten minutes. Keep the lock free for officer uploads.
func (i *Installer) LinkUploader(ctx context.Context, reuse bool) error {
	var key, requested string
	if !reuse {
		if _, err := i.selectUploaderClient(false); err != nil {
			return err
		}
		requested = i.WoWPath
		_, granted, err := i.grant(ctx)
		if err != nil {
			return err
		}
		if granted == "" {
			return config.ErrNoKey
		}
		key = granted
	}

	release, err := i.Lock(ctx)
	if err != nil {
		return err
	}
	defer release()
	saved, err := i.selectUploaderClient(reuse)
	if err != nil {
		return err
	}
	if reuse {
		if saved.UpdateKey == "" {
			return errors.New("run qm-uploader member link for this WoW folder")
		}
		orders, err := i.Store.LoadOrdersState()
		if err != nil {
			return err
		}
		saved.WithUploader, saved.WoWPath = true, i.WoWPath
		if err := i.Store.SaveInstaller(saved); err != nil {
			return err
		}
		notice := ""
		if i.Store.LoadInstallerState().Suspended || orders.Suspended {
			notice = relinkMessage(saved)
		}
		i.Store.Notice(config.MemberNotice, notice)
	} else {
		if !sameClient(requested, i.WoWPath) {
			return errors.New("the WoW folder changed. Run qm-uploader member link again")
		}
		if err := i.keepKey(key, []string{i.WoWPath}, true); err != nil {
			return err
		}
	}
	return i.Stop(ctx)
}

func (i *Installer) selectUploaderClient(reuse bool) (config.InstallerConfig, error) {
	cfg, err := i.Store.LoadConfig()
	if err != nil {
		return config.InstallerConfig{}, err
	}
	saved, err := i.Store.LoadInstaller()
	if err != nil && !errors.Is(err, config.ErrNoKey) {
		return saved, err
	}
	if cfg.WoWPath == "" {
		return saved, errors.New("run qm-uploader setup to select a WoW folder")
	}
	if saved.UpdateKey != "" && (reuse || !saved.WithUploader) {
		selection := *i
		selection.WoWPath = saved.WoWPath
		clients, err := selection.clients()
		if err != nil || len(clients) != 1 || !sameClient(clients[0], cfg.WoWPath) {
			return saved, errors.New("the installer uses other WoW folders. Keep it separate or run qm-installer forget first")
		}
	}
	i.WoWPath, i.InstallName = cfg.WoWPath, cfg.InstallName
	clients, err := i.clients()
	if err != nil || len(clients) != 1 {
		return saved, errors.New("select one WoW client with qm-uploader --wow FOLDER")
	}
	i.WoWPath = clients[0]
	return saved, nil
}

func sameClient(a, b string) bool {
	same, err := sameFile(a, b)
	return err == nil && same
}

// UploaderPass keeps the member samples and retry times between officer ticks.
// The caller owns the installer lock for both passes.
func (i Installer) UploaderPass() func(context.Context, string, time.Time, bool) error {
	i.Platform = "" // A member update must never replace or start the standalone installer.
	w := watcher{badSaves: map[string]config.FileSignature{}}
	wasRefused := false
	return func(ctx context.Context, path string, now time.Time, officerRefused bool) error {
		saved, err := i.uploaderLink(path)
		if err != nil || !saved.WithUploader {
			if w.client != nil {
				w.client.HTTP.CloseIdleConnections()
				w = watcher{badSaves: map[string]config.FileSignature{}}
			}
			return err
		}
		if officerRefused && !wasRefused {
			w.nextRefresh = time.Time{}
		}
		wasRefused = officerRefused
		_, err = i.watchSaved(ctx, &w, now, saved, officerRefused)
		return err
	}
}

func (i *Installer) uploaderLink(path string) (config.InstallerConfig, error) {
	saved, err := i.Store.LoadInstaller()
	if errors.Is(err, config.ErrNoKey) {
		return config.InstallerConfig{}, nil
	}
	if err == nil && saved.WithUploader {
		i.WoWPath = path
		err = i.CheckUploaderFolder(saved)
	}
	return saved, err
}

func (i *Installer) SyncUploaderLocked(ctx context.Context, path string) error {
	saved, err := i.uploaderLink(path)
	if err != nil || !saved.WithUploader {
		return err
	}
	return i.SyncLocked(ctx)
}

func (i *Installer) CheckUploaderFolder(saved config.InstallerConfig) error {
	if !sameClient(saved.WoWPath, i.WoWPath) {
		return errors.New("the member link uses another WoW folder. Run qm-uploader member link")
	}
	return nil
}
