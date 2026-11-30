cask "yggdrasil" do
  version "0.5.13"

  on_arm do
    sha256 "fb735c91fdc66504c1050994b1a18cdf0e0b24690f872999e759a444b2b0423e"
    url "https://github.com/Kamil-Nadaf/Yggdrasil/releases/download/v0.5.13/Yggdrasil-20261130-mac-arm64.dmg"
  end

  on_intel do
    sha256 "161f6d4717dae1aad06f7abfcb3568e6d5b02a215a1dca82651591a3c604fe26"
    url "https://github.com/Kamil-Nadaf/Yggdrasil/releases/download/v0.5.13/Yggdrasil-20261130-mac-intel.dmg"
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
