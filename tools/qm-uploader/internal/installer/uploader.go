package installer

import (
	"context"
	"errors"
	"time"

	"tigerteam.gg/qm-uploader/internal/config"
)

var errUploaderOwnsSync = errors.New("the uploader runs member sync. Run qm-uploader sync or qm-uploader member link")

// LinkUploader runs under the installer lock. Only the member browser flow can issue a member key.
func (i *Installer) LinkUploader(ctx context.Context, cfg config.Config, reuse bool) error {
	saved, err := i.Store.LoadInstaller()
	if err != nil && !errors.Is(err, config.ErrNoKey) {
		return err
	}
	if cfg.WoWPath == "" {
		return errors.New("run qm-uploader setup to select a WoW folder")
	}
	if saved.UpdateKey != "" && (reuse || !saved.WithUploader) {
		selection := *i
		selection.WoWPath = saved.WoWPath
		clients, err := selection.clients()
		if err != nil || len(clients) != 1 || !sameClient(clients[0], cfg.WoWPath) {
			return errors.New("the installer uses other WoW folders. Keep it separate or run qm-installer forget first")
		}
	}
	i.WoWPath, i.InstallName = cfg.WoWPath, cfg.InstallName
	clients, err := i.clients()
	if err != nil || len(clients) != 1 {
		return errors.New("select one WoW client with qm-uploader --wow FOLDER")
	}
	if reuse {
		if saved.UpdateKey == "" {
			return errors.New("run qm-uploader member link for this WoW folder")
		}
		saved.WithUploader, saved.WoWPath = true, clients[0]
		err = i.Store.SaveInstaller(saved)
	} else {
		_, key, linkErr := i.grant(ctx)
		if linkErr != nil {
			return linkErr
		}
		if key == "" {
			return config.ErrNoKey
		}
		i.WoWPath = clients[0]
		err = i.keepKey(key, clients, true)
	}
	if err != nil {
		return err
	}
	return i.Stop(ctx)
}

func sameClient(a, b string) bool {
	same, err := sameFile(a, b)
	return err == nil && same
}

// UploaderPass keeps the member samples and retry times between officer ticks.
// The caller owns the installer lock for both passes.
func (i *Installer) UploaderPass() func(context.Context, string, time.Time) error {
	w := watcher{badSaves: map[string]config.FileSignature{}}
	return func(ctx context.Context, path string, now time.Time) error {
		saved, err := i.uploaderLink(path)
		if err != nil || !saved.WithUploader {
			if w.client != nil {
				w.client.HTTP.CloseIdleConnections()
				w = watcher{badSaves: map[string]config.FileSignature{}}
			}
			return err
		}
		_, err = i.watchSaved(ctx, &w, now, saved)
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
