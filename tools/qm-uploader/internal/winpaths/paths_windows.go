//go:build windows

package winpaths

import (
	"runtime"
	"syscall"
	"unsafe"
)

type guid struct {
	data1 uint32
	data2 uint16
	data3 uint16
	data4 [8]byte
}

var folderIDs = map[Folder]guid{
	Desktop:  {0xb4bfcc3a, 0xdb2c, 0x424c, [8]byte{0xb0, 0x29, 0x7f, 0xe9, 0x9a, 0x87, 0xc6, 0x41}},
	Programs: {0xa77f5d77, 0x2e2b, 0x44c3, [8]byte{0xa6, 0xa2, 0xab, 0xa6, 0x01, 0x05, 0x4a, 0x51}},
	Startup:  {0xb97d20bb, 0xf46a, 0x4c97, [8]byte{0xba, 0x10, 0x5e, 0x36, 0x08, 0x43, 0x08, 0x54}},
}

var getKnownFolderPath = syscall.NewLazyDLL("shell32.dll").NewProc("SHGetKnownFolderPath")
var loadLibraryEx = syscall.NewLazyDLL("kernel32.dll").NewProc("LoadLibraryExW")

func knownFolder(folder Folder) string {
	id, ok := folderIDs[folder]
	if !ok || getKnownFolderPath.Find() != nil {
		return ""
	}

	module := loadOLE()
	if module == 0 {
		return ""
	}
	defer syscall.FreeLibrary(syscall.Handle(module))
	free, err := syscall.GetProcAddress(syscall.Handle(module), "CoTaskMemFree")
	if err != nil {
		return ""
	}

	var path *uint16
	const dontVerify = 0x00004000 // KF_FLAG_DONT_VERIFY
	hr, _, _ := getKnownFolderPath.Call(uintptr(unsafe.Pointer(&id)), dontVerify, 0, uintptr(unsafe.Pointer(&path)))
	if path == nil {
		return ""
	}
	defer syscall.SyscallN(free, uintptr(unsafe.Pointer(path)))
	if int32(hr) < 0 {
		return ""
	}
	var length int
	for *(*uint16)(unsafe.Add(unsafe.Pointer(path), 2*length)) != 0 {
		length++
	}
	return syscall.UTF16ToString(unsafe.Slice(path, length))
}

func loadOLE() uintptr {
	name, _ := syscall.UTF16PtrFromString("ole32.dll")
	const searchSystem32 = 0x00000800 // LOAD_LIBRARY_SEARCH_SYSTEM32
	module, _, _ := loadLibraryEx.Call(uintptr(unsafe.Pointer(name)), 0, searchSystem32)
	return module
}

// ChooseFolder runs the Windows Shell folder dialog on one COM apartment thread.
func ChooseFolder() string {
	shell := syscall.NewLazyDLL("shell32.dll")
	browse := shell.NewProc("SHBrowseForFolderW")
	toPath := shell.NewProc("SHGetPathFromIDListW")
	if browse.Find() != nil || toPath.Find() != nil {
		return ""
	}
	module := syscall.Handle(loadOLE())
	if module == 0 {
		return ""
	}
	defer syscall.FreeLibrary(module)
	initCOM, err := syscall.GetProcAddress(module, "CoInitializeEx")
	if err != nil {
		return ""
	}
	uninit, err := syscall.GetProcAddress(module, "CoUninitialize")
	if err != nil {
		return ""
	}
	free, err := syscall.GetProcAddress(module, "CoTaskMemFree")
	if err != nil {
		return ""
	}

	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	const apartmentThreaded = 2
	hr, _, _ := syscall.SyscallN(initCOM, 0, apartmentThreaded)
	if int32(hr) < 0 {
		return ""
	}
	defer syscall.SyscallN(uninit)

	type browseInfo struct {
		owner, root     uintptr
		display, title  *uint16
		flags           uint32
		callback, param uintptr
		image           int32
	}
	var display, path [syscall.MAX_PATH]uint16
	title, _ := syscall.UTF16PtrFromString("Choose your World of Warcraft folder")
	const (
		fileSystemOnly = 0x0001
		newDialog      = 0x0040
		noNewFolder    = 0x0200
	)
	info := browseInfo{display: &display[0], title: title, flags: fileSystemOnly | newDialog | noNewFolder}
	id, _, _ := browse.Call(uintptr(unsafe.Pointer(&info)))
	if id == 0 {
		return ""
	}
	defer syscall.SyscallN(free, id)
	ok, _, _ := toPath.Call(id, uintptr(unsafe.Pointer(&path[0])))
	if ok == 0 {
		return ""
	}
	return syscall.UTF16ToString(path[:])
}
