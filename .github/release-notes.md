## Verifying a download

Every file has a checksum file next to it (`ayana_linux_amd64.tar.gz.sha256`), and `SHA256SUMS`
lists them all. Download the file and its checksum file into one folder, then:

```bash
# Linux
sha256sum -c ayana_linux_amd64.tar.gz.sha256
# macOS
shasum -a 256 -c ayana_darwin_arm64.tar.gz.sha256
```

```powershell
# Windows: the two hashes must be the same
(Get-FileHash .\ayana_windows_amd64.zip -Algorithm SHA256).Hash
(Get-Content .\ayana_windows_amd64.zip.sha256).Split(' ')[0]
```

`install.sh` does this check itself before it installs anything.
