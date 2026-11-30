cask "yggdrasil" do
  version "0.5.14"

  on_arm do
    sha256 "8d2084bbd8c20ca196ddda8168f7713ecc99966b25c2a249c1852b7c77a80aed"
    url "https://github.com/Kamil-Nadaf/Yggdrasil/releases/download/v0.5.14/Yggdrasil-20261130-mac-arm64.dmg"
  end

  on_intel do
    sha256 "6c60465f2e90dd5fd1c1d4310d1f8dffb9d1b097bc91486d30968a49a01af01a"
    url "https://github.com/Kamil-Nadaf/Yggdrasil/releases/download/v0.5.14/Yggdrasil-20261130-mac-intel.dmg"
  end

  name "Yggdrasil"
  desc "Self-hosted research app: read arXiv papers, notes, LaTeX, slides"
  homepage "https://github.com/Kamil-Nadaf/Yggdrasil"

  livecheck do
    url :url
    strategy :github_latest
  end

  # The app is not code-signed; drop the quarantine flag so it opens without the Gatekeeper dialog.
  app "Yggdrasil.app"
  postflight do
    system_command "/usr/bin/xattr", args: ["-dr", "com.apple.quarantine", "#{appdir}/Yggdrasil.app"]
  end
end
