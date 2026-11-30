# PyInstaller build file for VITAL v5 - produces one single VITAL.exe
# Build on Windows with:  py -m PyInstaller --clean --noconfirm VITAL.spec

a = Analysis(
    ["helper.py"],
    pathex=[],
    binaries=[],
    datas=[
        ("index.html", "."),
        ("script.js", "."),
        ("style.css", "."),
    ],
    hiddenimports=["psutil", "pystray", "PIL"],
    hookspath=[],
    runtime_hooks=[],
    excludes=[],
    noarchive=False,
)
pyz = PYZ(a.pure)

exe = EXE(
    pyz,
    a.scripts,
    a.binaries,
    a.datas,
    [],
    name="VITAL",
    debug=False,
    bootloader_ignore_signals=False,
    strip=False,
    upx=True,
    upx_exclude=[],
    runtime_tmpdir=None,
    console=False,          # no black window - the app opens your browser instead
    disable_windowed_traceback=False,
    argv_emulation=False,
    target_arch=None,
    codesign_identity=None,
    entitlements_file=None,
)
