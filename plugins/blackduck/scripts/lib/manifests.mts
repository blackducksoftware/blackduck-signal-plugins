import { basename, extname } from 'node:path';

// Dependency manifests and lockfiles. Edits to these are reported to the user but never sent to Sigma.
export const MANIFEST_FILES = new Set([
  'package.json',
  'package-lock.json',
  'npm-shrinkwrap.json',
  'yarn.lock',
  'pnpm-lock.yaml',
  'requirements.txt',
  'setup.py',
  'setup.cfg',
  'pyproject.toml',
  'Pipfile',
  'Pipfile.lock',
  'poetry.lock',
  'uv.lock',
  'pom.xml',
  'build.gradle',
  'build.gradle.kts',
  'gradle.lockfile',
  'build.sbt',
  'Gemfile',
  'Gemfile.lock',
  'go.mod',
  'go.sum',
  'Cargo.toml',
  'Cargo.lock',
  'packages.config',
  'packages.lock.json',
  'composer.json',
  'composer.lock',
  'Podfile',
  'Podfile.lock',
  'Package.swift',
  'Package.resolved',
  'mix.exs',
  'mix.lock',
  'pubspec.yaml',
  'pubspec.lock',
  'Directory.Packages.props',
  'Directory.Build.props',
  'bun.lockb',
  'deno.json',
  'conanfile.txt',
  'vcpkg.json',
  'environment.yml',
]);

// Matched on the file extension, so `.lock` covers any lockfile that ends in it.
export const MANIFEST_EXTENSIONS = new Set(['.csproj', '.lock', '.fsproj', '.vbproj', '.gemspec']);

// Requirement files such as requirements-dev.txt. Matched on the file name only, so requirements/base.txt is not.
const REQUIREMENTS_FILE = /^requirements.*\.txt$/;

export const isManifestFile = (file: string) =>
  MANIFEST_FILES.has(basename(file)) ||
  REQUIREMENTS_FILE.test(basename(file)) ||
  MANIFEST_EXTENSIONS.has(extname(file).toLowerCase());
