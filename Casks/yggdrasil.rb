cask "yggdrasil" do
  version "0.5.15"

  on_arm do
    sha256 "e789cebcad1f1e2a5a542909a4009e826e6f4486893467af0c83c4d9127b64c4"
    url "https://github.com/Kamil-Nadaf/Yggdrasil/releases/download/v0.5.15/Yggdrasil-20261209-mac-arm64.dmg"
  end

  on_intel do
    sha256 "ee293d9344daa314acc1223e34c1599a337a0c1685fb80a025f15bd3c930a865"
    url "https://github.com/Kamil-Nadaf/Yggdrasil/releases/download/v0.5.15/Yggdrasil-20261209-mac-intel.dmg"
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
