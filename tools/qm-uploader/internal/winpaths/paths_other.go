//go:build !windows

package winpaths

func knownFolder(Folder) string { return "" }

func ChooseFolder() string { return "" }
