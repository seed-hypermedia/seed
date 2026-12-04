#!/bin/bash
set -euo pipefail
S="$(cd -- "$(dirname -- "$0")" && pwd)"
D="$HOME/read13-evidence/targets-vo"
P="$D/VoiceOverTargets.xcodeproj"
mkdir -p "$P/xcshareddata/xcschemes"
cp "$S/VoiceOverTargets.m" "$D/VoiceOverTargets.m"
cat > "$P/project.pbxproj" <<'PBX'
// !$*UTF8*$!
{
 archiveVersion = 1;
 classes = {};
 objectVersion = 56;
 objects = {
  000000000000000000000001 = {isa = PBXProject; attributes = {LastUpgradeCheck = 2720;}; buildConfigurationList = 00000000000000000000000A; compatibilityVersion = "Xcode 14.0"; developmentRegion = en; knownRegions = (en, Base); mainGroup = 000000000000000000000002; productRefGroup = 000000000000000000000003; projectDirPath = ""; projectRoot = ""; targets = (000000000000000000000004);};
  000000000000000000000002 = {isa = PBXGroup; children = (000000000000000000000005, 000000000000000000000003); sourceTree = "<group>";};
  000000000000000000000003 = {isa = PBXGroup; children = (000000000000000000000006); name = Products; sourceTree = "<group>";};
  000000000000000000000004 = {isa = PBXNativeTarget; buildConfigurationList = 00000000000000000000000B; buildPhases = (000000000000000000000008, 000000000000000000000009); buildRules = (); dependencies = (); name = VoiceOverTargets; productName = VoiceOverTargets; productReference = 000000000000000000000006; productType = "com.apple.product-type.bundle.ui-testing";};
  000000000000000000000005 = {isa = PBXFileReference; lastKnownFileType = sourcecode.c.objc; path = VoiceOverTargets.m; sourceTree = "<group>";};
  000000000000000000000006 = {isa = PBXFileReference; explicitFileType = wrapper.cfbundle; includeInIndex = 0; path = VoiceOverTargets.xctest; sourceTree = BUILT_PRODUCTS_DIR;};
  000000000000000000000007 = {isa = PBXBuildFile; fileRef = 000000000000000000000005;};
  000000000000000000000008 = {isa = PBXSourcesBuildPhase; buildActionMask = 2147483647; files = (000000000000000000000007); runOnlyForDeploymentPostprocessing = 0;};
  000000000000000000000009 = {isa = PBXFrameworksBuildPhase; buildActionMask = 2147483647; files = (); runOnlyForDeploymentPostprocessing = 0;};
  00000000000000000000000A = {isa = XCConfigurationList; buildConfigurations = (00000000000000000000000C); defaultConfigurationIsVisible = 0; defaultConfigurationName = Debug;};
  00000000000000000000000B = {isa = XCConfigurationList; buildConfigurations = (00000000000000000000000D); defaultConfigurationIsVisible = 0; defaultConfigurationName = Debug;};
  00000000000000000000000C = {isa = XCBuildConfiguration; buildSettings = {CLANG_ENABLE_MODULES = YES; CLANG_ENABLE_OBJC_ARC = YES; IPHONEOS_DEPLOYMENT_TARGET = 27.0; SDKROOT = iphonesimulator; SUPPORTED_PLATFORMS = iphonesimulator;}; name = Debug;};
  00000000000000000000000D = {isa = XCBuildConfiguration; buildSettings = {GENERATE_INFOPLIST_FILE = YES; PRODUCT_BUNDLE_IDENTIFIER = media.hyper.read13.targetsvo; PRODUCT_NAME = "$(TARGET_NAME)"; TARGETED_DEVICE_FAMILY = "1,2";}; name = Debug;};
 };
 rootObject = 000000000000000000000001;
}
PBX
cat > "$P/xcshareddata/xcschemes/VoiceOverTargets.xcscheme" <<'XML'
<?xml version="1.0" encoding="UTF-8"?>
<Scheme LastUpgradeVersion="2720" version="1.3">
  <BuildAction parallelizeBuildables="NO" buildImplicitDependencies="NO">
    <BuildActionEntries>
      <BuildActionEntry buildForTesting="YES" buildForRunning="NO" buildForProfiling="NO" buildForArchiving="NO" buildForAnalyzing="NO">
        <BuildableReference BuildableIdentifier="primary" BlueprintIdentifier="000000000000000000000004" BuildableName="VoiceOverTargets.xctest" BlueprintName="VoiceOverTargets" ReferencedContainer="container:VoiceOverTargets.xcodeproj"/>
      </BuildActionEntry>
    </BuildActionEntries>
  </BuildAction>
  <TestAction buildConfiguration="Debug" selectedDebuggerIdentifier="" selectedLauncherIdentifier="Xcode.IDEFoundation.Launcher.PosixSpawn" shouldUseLaunchSchemeArgsEnv="NO" enableMainThreadChecker="NO">
    <Testables>
      <TestableReference skipped="NO" parallelizable="NO">
        <BuildableReference BuildableIdentifier="primary" BlueprintIdentifier="000000000000000000000004" BuildableName="VoiceOverTargets.xctest" BlueprintName="VoiceOverTargets" ReferencedContainer="container:VoiceOverTargets.xcodeproj"/>
      </TestableReference>
    </Testables>
  </TestAction>
</Scheme>
XML
# Generic destination only: no UDID, boot, install, or test execution.
xcodebuild build-for-testing -project "$P" -scheme VoiceOverTargets \
    -destination 'generic/platform=iOS Simulator' -derivedDataPath "$D/derived" \
    ARCHS=arm64 ONLY_ACTIVE_ARCH=YES CODE_SIGNING_ALLOWED=NO COMPILER_INDEX_STORE_ENABLE=NO \
    >"$D/build.log" 2>&1 || { tail -100 "$D/build.log"; exit 1; }
find "$D/derived/Build/Products" -maxdepth 1 -name '*.xctestrun' -print
