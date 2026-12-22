interface GitHubAssetSpec {
  repo: string;
  releaseTag?: string;
  assetMatch: (platform: string, arch: string) => string | undefined;
  binaryInArchive?: string;
  hashiCorpReleaseProduct?: string;
  extraAssets?: (platform: string, arch: string) => string[];
  archiveCompanions?: (platform: string) => readonly string[];
}

export interface MavenJarSpec {
  groupId: string;
  artifactId: string;
  version: string;
  classifier?: string;
  repoBaseUrl?: string;
}

export interface ArchiveSpec {
  version: string;
  url: (platform: string, arch: string, version: string) => string | undefined;
  kind: "tgz" | "zip";
  launcher?: string;
  stripComponents?: number;
  treeMarker?: string;
}

export interface ToolDefinition {
  id: string;
  name: string;
  checkCommand: string;
  checkArgs: string[];
  installStrategy: "npm" | "pip" | "gem" | "github" | "maven" | "archive";
  packageName?: string;
  binaryName?: string;
  github?: GitHubAssetSpec;
  maven?: MavenJarSpec;
  archive?: ArchiveSpec;
  platformPackage?: PlatformPackageSpec;
}

export interface PlatformPackageSpec {
  base?: string;
  suffixes: Record<string, string>;
  binaries: string[];
}

type AssetPlatform = "linux" | "darwin" | "win32";

function isAssetPlatform(platform: string): platform is AssetPlatform {
  return platform === "linux" || platform === "darwin" || platform === "win32";
}

function archAssetMatch(
  table: Partial<Record<AssetPlatform, { x64?: string; arm64?: string }>>,
): (platform: string, arch: string) => string | undefined {
  return (platform, arch) => {
    if ((arch !== "x64" && arch !== "arm64") || !isAssetPlatform(platform)) return undefined;
    return table[platform]?.[arch];
  };
}

const OS_ARCH_ZIP_ASSETS = {
  linux: { x64: "linux_amd64.zip", arm64: "linux_arm64.zip" },
  darwin: { x64: "darwin_amd64.zip", arm64: "darwin_arm64.zip" },
  win32: { x64: "windows_amd64.zip", arm64: "windows_arm64.zip" },
};

export const TOOLS: ToolDefinition[] = [
  {
    id: "typescript-language-server",
    name: "TypeScript Language Server",
    checkCommand: "typescript-language-server",
    checkArgs: ["--version"],
    installStrategy: "npm",
    packageName: "typescript-language-server",
    binaryName: "typescript-language-server",
  },
  {
    id: "typescript",
    name: "TypeScript",
    checkCommand: "tsc",
    checkArgs: ["--version"],
    installStrategy: "npm",
    packageName: "typescript@5.9.3",
    binaryName: "tsc",
  },
  {
    id: "pyright",
    name: "Pyright",
    checkCommand: "pyright",
    checkArgs: ["--version"],
    installStrategy: "npm",
    packageName: "pyright",
    binaryName: "pyright",
  },
  {
    id: "prettier",
    name: "Prettier",
    checkCommand: "prettier",
    checkArgs: ["--version"],
    installStrategy: "npm",
    packageName: "prettier",
    binaryName: "prettier",
  },
  {
    id: "ruff",
    name: "Ruff",
    checkCommand: "ruff",
    checkArgs: ["--version"],
    installStrategy: "pip",
    packageName: "ruff",
    binaryName: "ruff",
  },
  {
    id: "jedi-language-server",
    name: "Jedi Language Server",
    checkCommand: "jedi-language-server",
    checkArgs: ["--version"],
    installStrategy: "pip",
    packageName: "jedi-language-server",
    binaryName: "jedi-language-server",
  },
  {
    id: "biome",
    name: "Biome",
    checkCommand: "biome",
    checkArgs: ["--version"],
    installStrategy: "npm",
    packageName: "@biomejs/biome",
    binaryName: "biome",
    platformPackage: {
      base: "@biomejs/cli",
      suffixes: {
        "linux-x64": "linux-x64",
        "linux-arm64": "linux-arm64",
        "darwin-x64": "darwin-x64",
        "darwin-arm64": "darwin-arm64",
        "win32-x64": "win32-x64",
        "win32-arm64": "win32-arm64",
      },
      binaries: ["biome"],
    },
  },
  {
    id: "ast-grep",
    name: "ast-grep CLI",
    checkCommand: "ast-grep",
    checkArgs: ["--version"],
    installStrategy: "npm",
    packageName: "@ast-grep/cli",
    binaryName: "ast-grep",
    platformPackage: {
      suffixes: {
        "linux-x64": "linux-x64-gnu",
        "linux-arm64": "linux-arm64-gnu",
        "darwin-x64": "darwin-x64",
        "darwin-arm64": "darwin-arm64",
        "win32-x64": "win32-x64-msvc",
        "win32-arm64": "win32-arm64-msvc",
        "win32-ia32": "win32-ia32-msvc",
      },
      binaries: ["ast-grep", "sg"],
    },
  },
  {
    id: "yamllint",
    name: "yamllint",
    checkCommand: "yamllint",
    checkArgs: ["--version"],
    installStrategy: "pip",
    packageName: "yamllint",
    binaryName: "yamllint",
  },
  {
    id: "sqlfluff",
    name: "sqlfluff",
    checkCommand: "sqlfluff",
    checkArgs: ["--version"],
    installStrategy: "pip",
    packageName: "sqlfluff",
    binaryName: "sqlfluff",
  },
  {
    id: "bash-language-server",
    name: "Bash Language Server",
    checkCommand: "bash-language-server",
    checkArgs: ["--version"],
    installStrategy: "npm",
    packageName: "bash-language-server",
    binaryName: "bash-language-server",
  },
  {
    id: "fish-lsp",
    name: "Fish Language Server",
    checkCommand: "fish-lsp",
    checkArgs: ["--version"],
    installStrategy: "npm",
    packageName: "fish-lsp",
    binaryName: "fish-lsp",
  },
  {
    id: "cmake-language-server",
    name: "CMake Language Server",
    checkCommand: "cmake-language-server",
    checkArgs: ["--version"],
    installStrategy: "pip",
    packageName: "cmake-language-server",
    binaryName: "cmake-language-server",
  },
  {
    id: "yaml-language-server",
    name: "YAML Language Server",
    checkCommand: "yaml-language-server",
    checkArgs: ["--version"],
    installStrategy: "npm",
    packageName: "yaml-language-server",
    binaryName: "yaml-language-server",
  },
  {
    id: "vscode-json-language-server",
    name: "VSCode JSON Language Server",
    checkCommand: "vscode-json-language-server",
    checkArgs: ["--version"],
    installStrategy: "npm",
    packageName: "vscode-langservers-extracted",
    binaryName: "vscode-json-language-server",
  },
  {
    id: "vscode-html-languageserver-bin",
    name: "VSCode HTML Language Server",
    checkCommand: "vscode-html-language-server",
    checkArgs: ["--version"],
    installStrategy: "npm",
    packageName: "vscode-html-languageserver-bin",
    binaryName: "vscode-html-language-server",
  },
  {
    id: "htmlhint",
    name: "HTMLHint",
    checkCommand: "htmlhint",
    checkArgs: ["--version"],
    installStrategy: "npm",
    packageName: "htmlhint",
    binaryName: "htmlhint",
  },
  {
    id: "hadolint",
    name: "Hadolint",
    checkCommand: "hadolint",
    checkArgs: ["--version"],
    installStrategy: "github",
    binaryName: "hadolint",
    github: {
      repo: "hadolint/hadolint",
      assetMatch: (platform, arch) => {
        if (platform === "linux") return arch === "arm64" ? "linux-arm64" : "linux-x86_64";
        if (platform === "darwin") return arch === "arm64" ? "macos-arm64" : "macos-x86_64";
        if (platform === "win32") return "windows-x86_64.exe";
        return undefined;
      },
    },
  },
  {
    id: "helm",
    name: "Helm",
    checkCommand: "helm",
    checkArgs: ["version", "--short"],
    installStrategy: "github",
    binaryName: "helm",
    github: {
      repo: "helm/helm",
      assetMatch: (platform, arch) => {
        const cpu = arch === "arm64" ? "arm64" : "amd64";
        if (platform === "linux") return `linux-${cpu}.tar.gz`;
        if (platform === "darwin") return `darwin-${cpu}.tar.gz`;
        if (platform === "win32") return `windows-${cpu}.zip`;
        return undefined;
      },
      binaryInArchive: "helm",
    },
  },
  {
    id: "opengrep",
    name: "Opengrep",
    checkCommand: "opengrep",
    checkArgs: ["--version"],
    installStrategy: "github",
    binaryName: "opengrep",
    github: {
      repo: "opengrep/opengrep",
      assetMatch: (platform, arch) => {
        if (platform === "linux")
          return arch === "arm64" ? "opengrep_linux_aarch64" : "opengrep_linux_x86";
        if (platform === "darwin")
          return arch === "arm64" ? "opengrep_osx_arm64" : "opengrep_osx_x86";
        if (platform === "win32") return "opengrep_windows_x86.zip";
        return undefined;
      },
      binaryInArchive: "opengrep",
      archiveCompanions: (platform) =>
        platform === "win32"
          ? [
              "libgcc_s_seh-1.dll",
              "libgmp-10.dll",
              "libpcre2-8-0.dll",
              "libstdc++-6.dll",
              "libwinpthread-1.dll",
              "libzstd-1.dll",
            ]
          : [],
    },
  },
  {
    id: "vscode-css-languageserver",
    name: "VSCode CSS Language Server",
    checkCommand: "vscode-css-language-server",
    checkArgs: ["--version"],
    installStrategy: "npm",
    packageName: "vscode-css-languageserver",
    binaryName: "vscode-css-language-server",
  },
  {
    id: "dockerfile-language-server-nodejs",
    name: "Dockerfile Language Server",
    checkCommand: "docker-langserver",
    checkArgs: ["--version"],
    installStrategy: "npm",
    packageName: "dockerfile-language-server-nodejs",
    binaryName: "docker-langserver",
  },
  {
    id: "intelephense",
    name: "Intelephense",
    checkCommand: "intelephense",
    checkArgs: ["--version"],
    installStrategy: "npm",
    packageName: "intelephense",
    binaryName: "intelephense",
  },
  {
    id: "@prisma/language-server",
    name: "Prisma Language Server",
    checkCommand: "prisma-language-server",
    checkArgs: ["--version"],
    installStrategy: "npm",
    packageName: "@prisma/language-server",
    binaryName: "prisma-language-server",
  },
  {
    id: "@vue/language-server",
    name: "Vue Language Server",
    checkCommand: "vue-language-server",
    checkArgs: ["--version"],
    installStrategy: "npm",
    packageName: "@vue/language-server",
    binaryName: "vue-language-server",
  },
  {
    id: "svelte-language-server",
    name: "Svelte Language Server",
    checkCommand: "svelteserver",
    checkArgs: ["--version"],
    installStrategy: "npm",
    packageName: "svelte-language-server",
    binaryName: "svelteserver",
  },
  {
    id: "markdownlint",
    name: "markdownlint-cli2",
    checkCommand: "markdownlint-cli2",
    checkArgs: ["--version"],
    installStrategy: "npm",
    packageName: "markdownlint-cli2",
    binaryName: "markdownlint-cli2",
  },
  {
    id: "mypy",
    name: "mypy",
    checkCommand: "mypy",
    checkArgs: ["--version"],
    installStrategy: "pip",
    packageName: "mypy",
    binaryName: "mypy",
  },
  {
    id: "rubocop",
    name: "RuboCop",
    checkCommand: "rubocop",
    checkArgs: ["--version"],
    installStrategy: "gem",
    packageName: "rubocop",
    binaryName: "rubocop",
  },
  {
    id: "stylelint",
    name: "Stylelint",
    checkCommand: "stylelint",
    checkArgs: ["--version"],
    installStrategy: "npm",
    packageName: "stylelint",
    binaryName: "stylelint",
  },
  {
    id: "oxlint",
    name: "Oxlint",
    checkCommand: "oxlint",
    checkArgs: ["--version"],
    installStrategy: "npm",
    packageName: "oxlint",
    binaryName: "oxlint",
  },
  {
    id: "shellcheck",
    name: "ShellCheck",
    checkCommand: "shellcheck",
    checkArgs: ["--version"],
    installStrategy: "github",
    binaryName: "shellcheck",
    github: {
      repo: "koalaman/shellcheck",
      assetMatch: (platform, arch) => {
        if (platform === "linux")
          return arch === "arm64" ? "linux.aarch64.tar.xz" : "linux.x86_64.tar.xz";
        if (platform === "darwin")
          return arch === "arm64" ? "darwin.aarch64.tar.xz" : "darwin.x86_64.tar.xz";
        if (platform === "win32") return "zip";
        return undefined;
      },
      binaryInArchive: "shellcheck",
    },
  },
  {
    id: "shfmt",
    name: "shfmt",
    checkCommand: "shfmt",
    checkArgs: ["--version"],
    installStrategy: "github",
    binaryName: "shfmt",
    github: {
      repo: "mvdan/sh",
      assetMatch: (platform, arch) => {
        if (platform === "linux") return arch === "arm64" ? "linux_arm64" : "linux_amd64";
        if (platform === "darwin") return arch === "arm64" ? "darwin_arm64" : "darwin_amd64";
        if (platform === "win32")
          return arch === "arm64" ? "windows_arm64.exe" : "windows_amd64.exe";
        return undefined;
      },
    },
  },
  {
    id: "rust-analyzer",
    name: "rust-analyzer",
    checkCommand: "rust-analyzer",
    checkArgs: ["--version"],
    installStrategy: "github",
    binaryName: "rust-analyzer",
    github: {
      repo: "rust-lang/rust-analyzer",
      assetMatch: (platform, arch) => {
        if (platform === "linux")
          return arch === "arm64" ? "aarch64-unknown-linux-gnu.gz" : "x86_64-unknown-linux-gnu.gz";
        if (platform === "darwin")
          return arch === "arm64" ? "aarch64-apple-darwin.gz" : "x86_64-apple-darwin.gz";
        if (platform === "win32") return "x86_64-pc-windows-msvc.zip";
        return undefined;
      },
    },
  },
  {
    id: "deno",
    name: "Deno",
    checkCommand: "deno",
    checkArgs: ["--version"],
    installStrategy: "github",
    binaryName: "deno",
    github: {
      repo: "denoland/deno",
      assetMatch: (platform, arch) => {
        if (platform === "linux")
          return arch === "arm64"
            ? "deno-aarch64-unknown-linux-gnu.zip"
            : "deno-x86_64-unknown-linux-gnu.zip";
        if (platform === "darwin")
          return arch === "arm64"
            ? "deno-aarch64-apple-darwin.zip"
            : "deno-x86_64-apple-darwin.zip";
        if (platform === "win32") return "deno-x86_64-pc-windows-msvc.zip";
        return undefined;
      },
    },
  },
  {
    id: "golangci-lint",
    name: "golangci-lint",
    checkCommand: "golangci-lint",
    checkArgs: ["--version"],
    installStrategy: "github",
    binaryName: "golangci-lint",
    github: {
      repo: "golangci/golangci-lint",
      assetMatch: (platform, arch) => {
        if (platform === "linux")
          return arch === "arm64" ? "linux-arm64.tar.gz" : "linux-amd64.tar.gz";
        if (platform === "darwin")
          return arch === "arm64" ? "darwin-arm64.tar.gz" : "darwin-amd64.tar.gz";
        if (platform === "win32")
          return arch === "arm64" ? "windows-arm64.zip" : "windows-amd64.zip";
        return undefined;
      },
      binaryInArchive: "golangci-lint",
    },
  },
  {
    id: "ktlint",
    name: "ktlint",
    checkCommand: "ktlint",
    checkArgs: ["--version"],
    installStrategy: "github",
    binaryName: "ktlint",
    github: {
      repo: "pinterest/ktlint",
      assetMatch: (platform, _arch) => {
        if (platform === "linux") return "ktlint";
        if (platform === "darwin") return "ktlint";
        if (platform === "win32") return "ktlint.bat";
        return undefined;
      },
      extraAssets: (platform) => (platform === "win32" ? ["ktlint"] : []),
    },
  },
  {
    id: "ktfmt",
    name: "ktfmt",
    checkCommand: "ktfmt",
    checkArgs: ["--version"],
    installStrategy: "maven",
    binaryName: "ktfmt",
    maven: {
      groupId: "com.facebook",
      artifactId: "ktfmt",
      version: "0.63",
      classifier: "with-dependencies",
    },
  },
  {
    id: "spotbugs",
    name: "SpotBugs",
    checkCommand: "spotbugs",
    checkArgs: ["-version"],
    installStrategy: "archive",
    binaryName: "spotbugs",
    archive: {
      version: "4.10.2",
      url: (_platform, _arch, version) =>
        `https://github.com/spotbugs/spotbugs/releases/download/${version}/spotbugs-${version}.tgz`,
      kind: "tgz",
      launcher: "bin/spotbugs",
    },
  },
  {
    id: "powershell-editor-services",
    name: "PowerShell Editor Services",
    checkCommand: "pwsh",
    checkArgs: ["-NoProfile", "-Command", "$PSVersionTable.PSVersion.ToString()"],
    installStrategy: "archive",
    binaryName: "powershell-editor-services",
    archive: {
      version: "4.6.0",
      url: (_platform, _arch, version) =>
        `https://github.com/PowerShell/PowerShellEditorServices/releases/download/v${version}/PowerShellEditorServices.zip`,
      kind: "zip",
      stripComponents: 0,
      treeMarker: "PowerShellEditorServices/Start-EditorServices.ps1",
    },
  },
  {
    id: "clangd",
    name: "clangd",
    checkCommand: "clangd",
    checkArgs: ["--version"],
    installStrategy: "archive",
    binaryName: "clangd",
    archive: {
      version: "22.1.0",
      url: (platform, arch, version) => {
        const base = `https://github.com/clangd/clangd/releases/download/${version}`;
        if (platform === "linux")
          return arch === "x64" ? `${base}/clangd-linux-${version}.zip` : undefined;
        if (platform === "darwin") return `${base}/clangd-mac-${version}.zip`;
        if (platform === "win32") return `${base}/clangd-windows-${version}.zip`;
        return undefined;
      },
      kind: "zip",
      stripComponents: 1,
      treeMarker: "bin",
    },
  },
  {
    id: "lua-language-server",
    name: "lua-language-server",
    checkCommand: "lua-language-server",
    checkArgs: ["--version"],
    installStrategy: "archive",
    binaryName: "lua-language-server",
    archive: {
      version: "3.18.2",
      url: (platform, arch, version) => {
        const base = `https://github.com/LuaLS/lua-language-server/releases/download/${version}`;
        if (platform === "linux")
          return arch === "arm64"
            ? `${base}/lua-language-server-${version}-linux-arm64.tar.gz`
            : `${base}/lua-language-server-${version}-linux-x64.tar.gz`;
        if (platform === "darwin")
          return arch === "arm64"
            ? `${base}/lua-language-server-${version}-darwin-arm64.tar.gz`
            : `${base}/lua-language-server-${version}-darwin-x64.tar.gz`;
        if (platform === "win32")
          return arch === "arm64"
            ? undefined
            : `${base}/lua-language-server-${version}-win32-x64.zip`;
        return undefined;
      },
      kind: "zip",
      stripComponents: 0,
      treeMarker: "bin",
    },
  },
  {
    id: "actionlint",
    name: "actionlint",
    checkCommand: "actionlint",
    checkArgs: ["--version"],
    installStrategy: "github",
    binaryName: "actionlint",
    github: {
      repo: "rhysd/actionlint",
      assetMatch: (platform, arch) => {
        if (platform === "linux")
          return arch === "arm64" ? "linux_arm64.tar.gz" : "linux_amd64.tar.gz";
        if (platform === "darwin")
          return arch === "arm64" ? "darwin_arm64.tar.gz" : "darwin_amd64.tar.gz";
        if (platform === "win32")
          return arch === "arm64" ? "windows_arm64.zip" : "windows_amd64.zip";
        return undefined;
      },
      binaryInArchive: "actionlint",
    },
  },
  {
    id: "zizmor",
    name: "zizmor",
    checkCommand: "zizmor",
    checkArgs: ["--version"],
    installStrategy: "github",
    binaryName: "zizmor",
    github: {
      repo: "zizmorcore/zizmor",
      assetMatch: (platform, arch) => {
        if (platform === "linux")
          return arch === "arm64"
            ? "aarch64-unknown-linux-gnu.tar.gz"
            : "x86_64-unknown-linux-gnu.tar.gz";
        if (platform === "darwin")
          return arch === "arm64" ? "aarch64-apple-darwin.tar.gz" : "x86_64-apple-darwin.tar.gz";
        if (platform === "win32") return "x86_64-pc-windows-msvc.zip";
        return undefined;
      },
      binaryInArchive: "zizmor",
    },
  },
  {
    id: "typos-lsp",
    name: "typos-lsp",
    checkCommand: "typos-lsp",
    checkArgs: ["--version"],
    installStrategy: "github",
    binaryName: "typos-lsp",
    github: {
      repo: "tekumara/typos-lsp",
      assetMatch: (platform, arch) => {
        if (platform === "linux")
          return arch === "arm64"
            ? "aarch64-unknown-linux-gnu.tar.gz"
            : "x86_64-unknown-linux-gnu.tar.gz";
        if (platform === "darwin")
          return arch === "arm64" ? "aarch64-apple-darwin.tar.gz" : "x86_64-apple-darwin.tar.gz";
        if (platform === "win32")
          return arch === "arm64" ? "aarch64-pc-windows-msvc.zip" : "x86_64-pc-windows-msvc.zip";
        return undefined;
      },
      binaryInArchive: "typos-lsp",
    },
  },
  {
    id: "tflint",
    name: "tflint",
    checkCommand: "tflint",
    checkArgs: ["--version"],
    installStrategy: "github",
    binaryName: "tflint",
    github: {
      repo: "terraform-linters/tflint",
      assetMatch: archAssetMatch(OS_ARCH_ZIP_ASSETS),
      binaryInArchive: "tflint",
    },
  },
  {
    id: "terragrunt",
    name: "terragrunt",
    checkCommand: "terragrunt",
    checkArgs: ["--version"],
    installStrategy: "github",
    binaryName: "terragrunt",
    github: {
      repo: "gruntwork-io/terragrunt",
      assetMatch: archAssetMatch({
        linux: {
          x64: "terragrunt_linux_amd64",
          arm64: "terragrunt_linux_arm64",
        },
        darwin: {
          x64: "terragrunt_darwin_amd64",
          arm64: "terragrunt_darwin_arm64",
        },
        win32: {
          x64: "terragrunt_windows_amd64.exe",
          arm64: "terragrunt_windows_amd64.exe",
        },
      }),
    },
  },
  {
    id: "swiftlint",
    name: "SwiftLint",
    checkCommand: "swiftlint",
    checkArgs: ["--version"],
    installStrategy: "github",
    binaryName: "swiftlint",
    github: {
      repo: "realm/SwiftLint",
      assetMatch: (platform, arch) => {
        if (platform === "darwin") return "portable_swiftlint.zip";
        if (platform === "linux")
          return arch === "arm64" ? "swiftlint_linux_arm64.zip" : "swiftlint_linux_amd64.zip";
        return undefined;
      },
      binaryInArchive: "swiftlint",
    },
  },
  {
    id: "taplo",
    name: "taplo",
    checkCommand: "taplo",
    checkArgs: ["--version"],
    installStrategy: "github",
    binaryName: "taplo",
    github: {
      repo: "tamasfe/taplo",
      assetMatch: (platform, arch) => {
        if (platform === "linux")
          return arch === "arm64" ? "taplo-linux-aarch64.gz" : "taplo-linux-x86_64.gz";
        if (platform === "darwin")
          return arch === "arm64" ? "taplo-darwin-aarch64.gz" : "taplo-darwin-x86_64.gz";
        if (platform === "win32") return "taplo-windows-x86_64.gz";
        return undefined;
      },
    },
  },
  {
    id: "vale",
    name: "Vale",
    checkCommand: "vale",
    checkArgs: ["--version"],
    installStrategy: "github",
    binaryName: "vale",
    github: {
      repo: "vale-cli/vale",
      releaseTag: "v3.14.2",
      assetMatch: (platform, arch) => {
        const version = "3.14.2";
        if (platform === "linux")
          return arch === "arm64"
            ? `vale_${version}_Linux_arm64.tar.gz`
            : `vale_${version}_Linux_64-bit.tar.gz`;
        if (platform === "darwin")
          return arch === "arm64"
            ? `vale_${version}_macOS_arm64.tar.gz`
            : `vale_${version}_macOS_64-bit.tar.gz`;
        if (platform === "win32") return `vale_${version}_Windows_64-bit.zip`;
        return undefined;
      },
      binaryInArchive: "vale",
    },
  },
  {
    id: "terraform-ls",
    name: "terraform-ls",
    checkCommand: "terraform-ls",
    checkArgs: ["version"],
    installStrategy: "github",
    binaryName: "terraform-ls",
    github: {
      repo: "hashicorp/terraform-ls",
      hashiCorpReleaseProduct: "terraform-ls",
      assetMatch: archAssetMatch(OS_ARCH_ZIP_ASSETS),
      binaryInArchive: "terraform-ls",
    },
  },
  {
    id: "zls",
    name: "zls",
    checkCommand: "zls",
    checkArgs: ["--version"],
    installStrategy: "github",
    binaryName: "zls",
    github: {
      repo: "zigtools/zls",
      assetMatch: (platform, arch) => {
        if (platform === "linux")
          return arch === "arm64" ? "aarch64-linux.tar.xz" : "x86_64-linux.tar.xz";
        if (platform === "darwin")
          return arch === "arm64" ? "aarch64-macos.tar.xz" : "x86_64-macos.tar.xz";
        if (platform === "win32")
          return arch === "arm64" ? "aarch64-windows.zip" : "x86_64-windows.zip";
        return undefined;
      },
      binaryInArchive: "zls",
    },
  },
  {
    id: "clojure-lsp",
    name: "clojure-lsp",
    checkCommand: "clojure-lsp",
    checkArgs: ["--version"],
    installStrategy: "github",
    binaryName: "clojure-lsp",
    github: {
      repo: "clojure-lsp/clojure-lsp",
      assetMatch: (platform, arch) => {
        if (platform === "linux")
          return arch === "arm64" ? "native-linux-aarch64.zip" : "native-linux-amd64.zip";
        if (platform === "darwin")
          return arch === "arm64" ? "native-macos-aarch64.zip" : "native-macos-amd64.zip";
        if (platform === "win32") return "native-windows-amd64.zip";
        return undefined;
      },
      binaryInArchive: "clojure-lsp",
    },
  },
  {
    id: "cue",
    name: "CUE",
    checkCommand: "cue",
    checkArgs: ["version"],
    installStrategy: "github",
    binaryName: "cue",
    github: {
      repo: "cue-lang/cue",
      assetMatch: (platform, arch) => {
        if (platform === "linux")
          return arch === "arm64" ? "linux_arm64.tar.gz" : "linux_amd64.tar.gz";
        if (platform === "darwin")
          return arch === "arm64" ? "darwin_arm64.tar.gz" : "darwin_amd64.tar.gz";
        if (platform === "win32")
          return arch === "arm64" ? "windows_arm64.zip" : "windows_amd64.zip";
        return undefined;
      },
      binaryInArchive: "cue",
    },
  },
  {
    id: "gleam",
    name: "Gleam",
    checkCommand: "gleam",
    checkArgs: ["--version"],
    installStrategy: "github",
    binaryName: "gleam",
    github: {
      repo: "gleam-lang/gleam",
      assetMatch: (platform, arch) => {
        if (platform === "linux")
          return arch === "arm64"
            ? "aarch64-unknown-linux-musl.tar.gz"
            : "x86_64-unknown-linux-musl.tar.gz";
        if (platform === "darwin")
          return arch === "arm64" ? "aarch64-apple-darwin.tar.gz" : "x86_64-apple-darwin.tar.gz";
        if (platform === "win32")
          return arch === "arm64" ? "aarch64-pc-windows-msvc.zip" : "x86_64-pc-windows-msvc.zip";
        return undefined;
      },
      binaryInArchive: "gleam",
    },
  },
  {
    id: "marksman",
    name: "Marksman",
    checkCommand: "marksman",
    checkArgs: ["--version"],
    installStrategy: "github",
    binaryName: "marksman",
    github: {
      repo: "artempyanykh/marksman",
      assetMatch: (platform, arch) => {
        if (platform === "linux")
          return arch === "arm64" ? "marksman-linux-arm64" : "marksman-linux-x64";
        if (platform === "darwin") return "marksman-macos";
        if (platform === "win32") return "marksman.exe";
        return undefined;
      },
    },
  },
  {
    id: "expert",
    name: "Expert",
    checkCommand: "expert",
    checkArgs: ["--version"],
    installStrategy: "github",
    binaryName: "expert",
    github: {
      repo: "expert-lsp/expert",
      assetMatch: (platform, arch) => {
        if (arch !== "x64" && arch !== "arm64") return undefined;
        if (platform === "linux")
          return arch === "arm64" ? "expert_linux_arm64" : "expert_linux_amd64";
        if (platform === "darwin")
          return arch === "arm64" ? "expert_darwin_arm64" : "expert_darwin_amd64";
        if (platform === "win32") return "expert_windows_amd64.exe";
        return undefined;
      },
    },
  },
];
