import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  describeToolchain, detectJavaToolchain, findMainClass, gradleRunJdk, hostTools, javaDockerfile, javaImages, jdkMajor, maxJdkForGradle,
  readPins, type RepoReader,
} from '../../src/domain/java-toolchain.js';
import { javaProblem, parseConfig } from '../../src/domain/config.js';

function repo(files: Record<string, string>): RepoReader {
  return {
    read: (rel) => (rel in files ? files[rel] : null),
    files: (dir) => Object.keys(files).filter((f) => dir === '.' || f.startsWith(`${dir}/`)),
  };
}

const pom = (body: string) => `<?xml version="1.0"?>\n<project>\n${body}\n</project>`;

test('JDK numbers as people write them', () => {
  assert.equal(jdkMajor('1.8'), 8);
  assert.equal(jdkMajor('17'), 17);
  assert.equal(jdkMajor('21.0.2'), 21);
  assert.equal(jdkMajor('temurin-21.0.2+13.0.LTS'), 21);
  assert.equal(jdkMajor('17.0.9-tem'), 17);
  assert.equal(jdkMajor('corretto-11'), 11);
  assert.equal(jdkMajor('"17"'), 17);
  assert.equal(jdkMajor('latest'), null);
});

test('Maven multi-module with a wrapper: module, aggregator root, wrapper version, JDK from a parent property', () => {
  const r = repo({
    'pom.xml': pom('<packaging>pom</packaging><properties><java.version>17</java.version><maven.compiler.release>${java.version}</maven.compiler.release></properties><modules><module>common/ledger</module><module>services/payments</module></modules>'),
    'mvnw': '#!/bin/sh', '.mvn/wrapper/maven-wrapper.properties': 'distributionUrl=https://repo.maven.apache.org/maven2/org/apache/maven/apache-maven/3.9.6/apache-maven-3.9.6-bin.zip',
    'common/ledger/pom.xml': pom('<artifactId>ledger</artifactId>'),
    'services/payments/pom.xml': pom('<artifactId>payments</artifactId>'),
    'services/payments/src/main/java/com/h/payments/App.java': 'package com.h.payments;\npublic class App { public static void main(String[] a) {} }',
  });
  const tc = detectJavaToolchain(r, 'services/payments/src/test/java/com/h')!;
  assert.equal(tc.tool, 'maven');
  assert.equal(tc.module, 'services/payments');
  assert.equal(tc.buildRoot, '.');
  assert.equal(tc.wrapper, true);
  assert.deepEqual(tc.toolVersion, { value: '3.9.6', from: '.mvn/wrapper/maven-wrapper.properties' });
  assert.equal(tc.jdk.major, 17);
  assert.match(tc.jdk.from, /^pom\.xml \(maven\.compiler\.release\)$/);
  assert.deepEqual(hostTools(tc).specs, ['java@temurin-17']);
  assert.match(describeToolchain(tc), /Maven 3\.9\.6 \(wrapper\) on JDK 17 .*module services\/payments of the build in \./);
  const df = javaDockerfile(tc, 'com.h.payments.App', 8080);
  assert.match(df, /FROM eclipse-temurin:17-jdk AS build/);
  assert.match(df, /sh \.\/mvnw -B .* -pl services\/payments -am package/);
  assert.match(df, /--mount=type=cache,id=verilizer-java-m2,target=\/cache\/m2/);
  assert.match(df, /cp -r services\/payments\/target\/classes \/out\/classes/);
  assert.match(df, /FROM eclipse-temurin:17-jre/);
  assert.match(df, /"\/app\/classes:\/app\/lib\/\*", "com\.h\.payments\.App"/);
});

test('Maven without a wrapper: Spring Boot parent default and the maven image', () => {
  const r = repo({ 'orders/pom.xml': pom('<parent><groupId>org.springframework.boot</groupId><artifactId>spring-boot-starter-parent</artifactId><version>3.3.4</version></parent>') });
  const tc = detectJavaToolchain(r, 'orders')!;
  assert.equal(tc.wrapper, false);
  assert.equal(tc.buildRoot, 'orders');
  assert.equal(tc.jdk.major, 17);
  assert.match(tc.jdk.from, /Spring Boot 3 parent default/);
  assert.deepEqual(hostTools(tc).specs, ['java@temurin-17', 'maven@3.9']);
  assert.deepEqual(javaImages(tc), { build: 'maven:3.9-eclipse-temurin-17', run: 'eclipse-temurin:17-jre', command: 'mvn' });
  assert.doesNotMatch(javaDockerfile(tc, 'x.App'), / -pl /);
});

test('Maven compiler plugin release, and nothing at all gives the default', () => {
  const r = repo({ 'pom.xml': pom('<build><plugins><plugin><artifactId>maven-compiler-plugin</artifactId><configuration><release>11</release></configuration></plugin></plugins></build>') });
  assert.equal(detectJavaToolchain(r, '.')!.jdk.major, 11);
  const bare = detectJavaToolchain(repo({ 'pom.xml': pom('') }), '.')!;
  assert.equal(bare.jdk.major, 21);
  assert.match(bare.jdk.from, /default/);
  // a JDK 11 project records with wiz on 17 (its helper needs 17); --release keeps the bytecode at 11
  assert.deepEqual(hostTools(detectJavaToolchain(r, '.')!).specs, ['java@temurin-17', 'maven@3.9']);
});

test('Gradle Kotlin DSL, multi-project, toolchain in the root build, wrapper with its jar', () => {
  const r = repo({
    'settings.gradle.kts': 'rootProject.name = "rates"\ninclude("api", "core")',
    'build.gradle.kts': 'subprojects {\n  apply(plugin = "java")\n  extensions.configure<JavaPluginExtension> { toolchain { languageVersion.set(JavaLanguageVersion.of(21)) } }\n}',
    'api/build.gradle.kts': 'plugins { application }\napplication { mainClass.set("rates.api.Main") }',
    'gradlew': '#!/bin/sh', 'gradle/wrapper/gradle-wrapper.jar': 'PK', 'gradle/wrapper/gradle-wrapper.properties': 'distributionUrl=https\\://services.gradle.org/distributions/gradle-8.10.2-bin.zip',
  });
  const tc = detectJavaToolchain(r, 'api')!;
  assert.equal(tc.tool, 'gradle');
  assert.equal(tc.buildRoot, '.');
  assert.equal(tc.gradleProject, ':api');
  assert.equal(tc.wrapper, true);
  assert.equal(tc.toolVersion!.value, '8.10.2');
  assert.deepEqual(tc.jdk, { major: 21, from: 'build.gradle.kts (toolchain)' });
  assert.deepEqual(findMainClass(r, 'api'), { value: 'rates.api.Main', from: 'api/build.gradle.kts' });
  const df = javaDockerfile(tc, 'rates.api.Main');
  assert.match(df, /FROM eclipse-temurin:21-jdk AS build/);
  assert.match(df, /sh \.\/gradlew --no-daemon .* :api:verilizerRuntime -x test/);
  assert.match(df, /id=verilizer-java-gradle/);
  assert.match(df, /cp -r api\/build\/verilizer-runtime\/\. \/out\//);
});

test('Gradle without a wrapper: jvmToolchain, a convention plugin, and the gradle image', () => {
  const r = repo({
    'settings.gradle': "include 'svc'",
    'buildSrc/src/main/groovy/java-conventions.gradle': "plugins { id 'java' }\njava { sourceCompatibility = JavaVersion.VERSION_17 }",
    'svc/build.gradle': "plugins { id 'java-conventions' }",
  });
  const tc = detectJavaToolchain(r, 'svc')!;
  assert.equal(tc.wrapper, false);
  assert.equal(tc.jdk.major, 17);
  assert.match(tc.jdk.from, /buildSrc\/src\/main\/groovy\/java-conventions\.gradle/);
  assert.deepEqual(hostTools(tc).specs, ['java@temurin-17', 'gradle@8']);
  assert.equal(javaImages(tc).build, 'gradle:8-jdk17');
  const kt = detectJavaToolchain(repo({ 'build.gradle.kts': 'kotlin { jvmToolchain(21) }' }), '.')!;
  assert.equal(kt.jdk.major, 21);
});

test('a Gradle wrapper without its jar is no wrapper, but still says the version', () => {
  const r = repo({ 'build.gradle': "java { toolchain { languageVersion = JavaLanguageVersion.of(17) } }", 'gradlew': '', 'gradle/wrapper/gradle-wrapper.properties': 'distributionUrl=https\\://services.gradle.org/distributions/gradle-8.5-all.zip' });
  const tc = detectJavaToolchain(r, '.')!;
  assert.equal(tc.wrapper, false);
  assert.equal(tc.toolVersion!.value, '8.5');
  assert.deepEqual(hostTools(tc).specs, ['java@temurin-17', 'gradle@8.5']);
});

test('pin files win over build files and keep the vendor', () => {
  const base = { 'pom.xml': pom('<properties><java.version>11</java.version></properties>') };
  assert.deepEqual(detectJavaToolchain(repo({ ...base, '.java-version': '17\n' }), '.')!.jdk, { major: 17, from: '.java-version' });
  assert.deepEqual(detectJavaToolchain(repo({ ...base, '.tool-versions': 'nodejs 20\njava corretto-21.0.2.13.1\nmaven 3.8.8\n' }), '.')!.jdk,
    { major: 21, vendor: 'corretto', from: '.tool-versions' });
  assert.deepEqual(detectJavaToolchain(repo({ ...base, '.sdkmanrc': 'java=21.0.1-tem\n' }), '.')!.jdk, { major: 21, vendor: 'temurin', from: '.sdkmanrc' });
  const mise = repo({ ...base, 'mise.toml': '[env]\nX = "1"\n[tools]\njava = "zulu-17"\nmaven = "3.9.9"\n' });
  assert.deepEqual(readPins(mise, '.'), { java: { value: 'zulu-17', from: 'mise.toml' }, maven: { value: '3.9.9', from: 'mise.toml' } });
  assert.deepEqual(hostTools(detectJavaToolchain(mise, '.')!).specs, ['java@zulu-17', 'maven@3.9.9']);
  // nearest folder first
  const nested = repo({ ...base, '.java-version': '17', 'svc/pom.xml': pom(''), 'svc/.java-version': '21' });
  assert.equal(detectJavaToolchain(nested, 'svc')!.jdk.major, 21);
});

test('Gradle too old for the JDK runs on an older JDK and the toolchain compiles', () => {
  assert.equal(maxJdkForGradle('7.6.1'), 19);
  assert.equal(maxJdkForGradle('8.5'), 21);
  assert.equal(maxJdkForGradle('9.1.0'), 25);
  const r = repo({ 'build.gradle': 'java { toolchain { languageVersion = JavaLanguageVersion.of(21) } }', 'gradlew': '', 'gradle/wrapper/gradle-wrapper.jar': '', 'gradle/wrapper/gradle-wrapper.properties': 'distributionUrl=gradle-7.6-bin.zip' });
  const tc = detectJavaToolchain(r, '.')!;
  assert.equal(gradleRunJdk(tc), 19);
  assert.deepEqual(hostTools(tc), { runJdk: 'java@temurin-19', extraJdks: ['java@temurin-21'], specs: ['java@temurin-19', 'java@temurin-21'] });
});

test('both pom.xml and build.gradle: the wrapper decides', () => {
  const r = repo({ 'pom.xml': pom(''), 'build.gradle': '', 'mvnw': '', '.mvn/wrapper/maven-wrapper.properties': '' });
  assert.equal(detectJavaToolchain(r, '.')!.tool, 'maven');
  assert.equal(detectJavaToolchain(repo({ 'pom.xml': pom(''), 'build.gradle': '' }), '.')!.tool, 'gradle');
  assert.equal(detectJavaToolchain(repo({ 'README.md': '' }), '.'), null);
});

test('main class: Spring Boot application, a single plain main, or a clear problem', () => {
  const boot = repo({ 'svc/pom.xml': pom(''), 'svc/src/main/java/a/b/App.java': 'package a.b;\n@SpringBootApplication\npublic class App {}', 'svc/src/main/java/a/b/Tool.java': 'package a.b;\nclass Tool { public static void main(String... a) {} }' });
  assert.deepEqual(findMainClass(boot, 'svc'), { value: 'a.b.App', from: 'svc/src/main/java/a/b/App.java' });
  const plain = repo({ 'pom.xml': pom(''), 'src/main/java/x/Main.java': 'package x;\npublic final class Main {\n  public static void main(final String[] args) {}\n}' });
  assert.equal((findMainClass(plain, '.') as { value: string }).value, 'x.Main');
  const two = repo({ 'pom.xml': pom(''), 'src/main/java/x/A.java': 'package x; class A { public static void main(String[] a) {} }', 'src/main/java/x/B.java': 'package x; class B { public static void main(String[] a) {} }' });
  assert.match((findMainClass(two, '.') as { problem: string }).problem, /2 classes .* java: \{ main: \.\.\. \}/);
  assert.match((findMainClass(repo({ 'pom.xml': pom('') }), '.') as { problem: string }).problem, /No main class/);
  const pomMain = repo({ 'pom.xml': pom('<properties><start-class>x.Start</start-class></properties>') });
  assert.equal((findMainClass(pomMain, '.') as { value: string }).value, 'x.Start');
});

test('verilizer.yaml: java as the way a service is built', () => {
  const yaml = (svc: string) => `version: 1\nservices:\n  billing:\n    path: billing\n${svc}\n    port: 8082\n`;
  const ok = parseConfig(yaml('    java: { main: com.example.billing.BillingApplication, jdk: 21 }'));
  assert.ok(ok.ok, JSON.stringify(ok));
  if (ok.ok) assert.deepEqual(ok.config.services.billing.java, { main: 'com.example.billing.BillingApplication', jdk: 21 });
  const empty = parseConfig(yaml('    java: {}'));
  assert.ok(empty.ok && empty.config.services.billing.java);
  const both = parseConfig(yaml('    java: {}\n    image: x'));
  assert.ok(!both.ok && both.errors.some((e) => /exactly one of build, dockerfile, image or java/.test(e)));
  assert.match(javaProblem({ jdk: 3 })!, /JDK feature version/);
  assert.match(javaProblem({ main: 'not a class' })!, /class name/);
  assert.match(javaProblem({ mainClass: 'x' })!, /unknown key mainClass/);
  assert.match(javaProblem('yes')!, /mapping/);
});
