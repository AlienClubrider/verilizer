# Java in Verilizer

Verilizer builds Java services (Run screen) and records temporary JUnit tests (Wizualizer tab) with the JDK and the Maven or
Gradle each repo asks for. The machine needs Docker and mise (https://mise.jdx.dev), not a JDK, Maven or Gradle.

## What Verilizer reads
From the module (the folder with `pom.xml` or `build.gradle(.kts)`):
- **Tool and build root**: the top `pom.xml` listing the module, or the folder with `settings.gradle(.kts)`. Multi-module works.
- **Wrapper**: `mvnw` + `.mvn/wrapper/maven-wrapper.properties`, `gradlew` + `gradle-wrapper.jar`. Version from `distributionUrl`;
  without a wrapper from `.tool-versions`, `mise.toml` or `.sdkmanrc`, else Maven 3.9 / Gradle 8.
- **JDK**: a pin file first (`mise.toml`, `.tool-versions`, `.sdkmanrc`, `.java-version`; vendor kept), then Maven
  `maven.compiler.release`, `java.version`, compiler `<release>` (parents and `${}` resolved, Spring Boot 3 parent = 17), Gradle
  `JavaLanguageVersion.of`, `jvmToolchain`, `sourceCompatibility` (also root build and `buildSrc`). Else 21.
- **Main class**: `mainClass`/`start-class`, else `@SpringBootApplication`, else the only `main`.

## How it provides them
- **Services**: verilizer.yaml says `java: {}` (or `{ main: com.x.App, jdk: 21 }`). Verilizer writes a Dockerfile for that start
  only (on stdin, never in the repo): build with the wrapper on `eclipse-temurin:<jdk>-jdk`, or on `maven:<v>-eclipse-temurin-<jdk>`
  / `gradle:<v>-jdk<jdk>`, then run the main class with its runtime jars on `eclipse-temurin:<jdk>-jre`. No fat jar needed, so
  Spring Boot and plain main classes work alike. Official multi-arch images, native on Apple Silicon.
- **Wizualizer**: the recorder built into Verilizer runs on the host, so Verilizer has mise install `java@<vendor>-<jdk>` (plus `maven@`/`gradle@` without a
  wrapper) once, and starts the recorder with mise's `PATH` and `JAVA_HOME`. The recorder itself needs Python 3.12+; with none on
  the machine (a Mac's own `python3` is 3.9), mise installs `python@3.13` alongside the JDK. Gradle also gets the JDK as
  `org.gradle.java.installations.paths`, so toolchains need no download. Projects below 17 record on JDK 17 (the recorder needs it).
  No mise on the machine: Verilizer downloads its own (one pinned release, checked against its SHA-256) into
  `~/.verilizer/tools/mise` the first time, and keeps everything that mise installs there too. Your mise, when you have one, is used instead.

**Why mise**: one binary on Linux and macOS that reads the pin files teams already have and installs any JDK vendor, Maven
and Gradle side by side. Wrappers alone give no JDK and many repos lack one. SDKMAN is a shell function, awkward from a
server. The recorder inside the project's image would mean adding it and its debugger link to every image. Verilizer sets
`MISE_USE_VERSIONS_HOST_TRACK=false` and `MISE_AUTO_UPDATE=false`, and runs mise outside the repo so a repo's `mise.toml` is never run.

## Dependencies
Fetched from the project's own repositories. Docker builds keep `~/.m2` and the Gradle home in BuildKit caches shared by every
branch and repo; `~/.m2/settings.xml` and `~/.gradle/gradle.properties` (mirrors, private repos) go in as build secrets, never
into an image. Wizualizer uses your own `~/.m2` and `~/.gradle`. java-shop (Maven + Gradle): first start 122 s, new branch 32 s,
same commit again 16 s.

## Temporary tests
Kept in `~/.verilizer/wizualizer/`. A run checks the branch's last commit out into a throwaway worktree, copies the tests into
`src/test/java` and runs that module's tests (`-pl module -am`, `:module:test`), so they compile against the project, its sibling
modules and test dependencies. The worktree is then removed; the branch never gets a file.

## Not supported
Kotlin/Scala/Groovy code; Ant, sbt, Bazel; Gradle toolchains needing a second JDK inside the Docker build; repositories only
reachable over a VPN the containers can't use; settings outside the default places. Recordings were tested on Linux only: the macOS paths
(mise's macOS builds, arm64 images, mise's `JAVA_HOME`) follow the tools' docs but were not run.
