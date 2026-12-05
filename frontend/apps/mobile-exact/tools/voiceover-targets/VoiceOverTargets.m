#import <XCTest/XCTest.h>
#import <XCUIAutomation/XCUIAutomation.h>

@interface VoiceOverTargets : XCTestCase
@end

@implementation VoiceOverTargets

- (XCUIElement *)control:(XCUIApplication *)app id:(NSString *)identifier label:(NSString *)label {
    XCUIElementQuery *elements = [app descendantsMatchingType:XCUIElementTypeAny];
    XCUIElement *byID = [elements matchingPredicate:[NSPredicate predicateWithFormat:@"identifier == %@", identifier]].firstMatch;
    if ([byID waitForExistenceWithTimeout:3] && byID.hittable) return byID;
    NSPredicate *labelMatch = [NSPredicate predicateWithFormat:@"(elementType == %lu OR elementType == %lu) AND label BEGINSWITH[cd] %@", (unsigned long)XCUIElementTypeButton, (unsigned long)XCUIElementTypeCell, label];
    return [elements matchingPredicate:labelMatch].firstMatch;
}

- (BOOL)disable:(XCUIVoiceOverService *)vo context:(NSString *)context {
    NSError *e = nil;
    BOOL ok = [vo disableAndReturnError:&e];
    BOOL enabled = vo.enabled;
    NSLog(@"VO_DISABLE context=%@ ok=%d enabled=%d domain=%@ code=%ld error=%@", context, ok, enabled, e.domain, (long)e.code, e);
    if (!ok || enabled) XCTFail(@"Could not restore VoiceOver off (%@): %@", context, e);
    return ok && !enabled;
}

- (BOOL)match:(XCUIVoiceOverOutput *)output id:(NSString *)identifier label:(NSString *)label {
    NSString *speech = output.utterance ?: @"";
    if ([speech rangeOfString:label options:NSCaseInsensitiveSearch | NSDiacriticInsensitiveSearch | NSAnchoredSearch].location != 0) return NO;
    if (speech.length > label.length && [[NSCharacterSet alphanumericCharacterSet] characterIsMember:[speech characterAtIndex:label.length]]) return NO;
    NSLog(@"VO_FOCUS id=%@ speech=%@", identifier, speech);
    return YES;
}

- (BOOL)focus:(NSString *)identifier label:(NSString *)label service:(XCUIVoiceOverService *)vo {
    NSError *e = nil;
    BOOL ok = [vo enableAndReturnError:&e];
    NSLog(@"VO_ENABLE id=%@ ok=%d enabled=%d domain=%@ code=%ld error=%@", identifier, ok, vo.enabled, e.domain, (long)e.code, e);
    if (!ok || !vo.enabled) {
        XCTFail(@"VoiceOver did not enable; runtime/service dependency not established: %@", e);
        return NO;
    }
    e = nil;
    XCUIVoiceOverOutput *output = [vo currentSpeechAndReturnError:&e];
    NSLog(@"VO_CURRENT id=%@ speech=%@ domain=%@ code=%ld", identifier, output.utterance, e.domain, (long)e.code);
    if ([self match:output id:identifier label:label]) return YES;
    for (int i = 0; i < 35; ++i) {
        e = nil;
        output = [vo moveForwardAndReturnError:&e];
        NSLog(@"VO_FORWARD id=%@ step=%d speech=%@ domain=%@ code=%ld", identifier, i+1, output.utterance, e.domain, (long)e.code);
        if ([self match:output id:identifier label:label]) return YES;
        if (e || !output) break;
    }
    XCTFail(@"No matching VoiceOver speech for %@ (%@); last error: %@", identifier, label, e);
    return NO;
}

- (BOOL)visit:(NSString *)identifier label:(NSString *)label app:(XCUIApplication *)app service:(XCUIVoiceOverService *)vo {
    if (vo.enabled) { XCTFail(@"Unexpected active service before %@", identifier); return NO; }
    XCUIElement *element = [self control:app id:identifier label:label];
    if (![element waitForExistenceWithTimeout:5]) {
        XCTFail(@"Missing %@ (%@); stage Seed on the browser trail (English UI)", identifier, label);
        return NO;
    }
    NSString *visibleLabel = element.label;
    if ([visibleLabel rangeOfString:label options:NSCaseInsensitiveSearch | NSAnchoredSearch].location != 0) visibleLabel = label;
    BOOL focused = [self focus:identifier label:visibleLabel service:vo];
    if (focused) NSLog(@"VO_ACTIVATION_UNAVAILABLE id=%@ no public focused-item action in XCUIVoiceOverService", identifier);
    if (![self disable:vo context:identifier] || !focused) return NO;
    // Transition only to stage the next surface; this is NOT VoiceOver activation.
    NSLog(@"VO_OFF_SETUP_TAP id=%@", identifier);
    [element tap];
    return YES;
}

- (BOOL)expect:(NSString *)identifier label:(NSString *)label app:(XCUIApplication *)app after:(NSString *)action {
    BOOL exists = [[self control:app id:identifier label:label] waitForExistenceWithTimeout:6];
    NSLog(@"VO_OFF_DESTINATION after=%@ id=%@ observed=%d (not VoiceOver activation)", action, identifier, exists);
    if (!exists) XCTFail(@"VO-off setup after %@ did not reach %@", action, identifier);
    return exists;
}

- (void)testFocusTargets {
    self.continueAfterFailure = YES;
    if (@available(iOS 27.0, *)) {
        XCUIVoiceOverService *vo = XCUIDevice.sharedDevice.voiceOverService;
        BOOL initiallyEnabled = vo.enabled;
        NSLog(@"VO_INITIAL enabled=%d service=%@", initiallyEnabled, vo.debugDescription);
        if (initiallyEnabled) { XCTSkip(@"VoiceOver already enabled: preserving the owner's state"); return; }
        BOOL attempted = NO;
        @try {
            XCUIApplication *app = [[XCUIApplication alloc] initWithBundleIdentifier:@"media.hyper.seed"];
            [app activate]; // Installed Seed; never launch/reset it with test arguments.
            if (![[self control:app id:@"trail-address" label:@"Address and controls"] waitForExistenceWithTimeout:6]) {
                XCTFail(@"Stage installed Seed at a browser trail with Address and controls before running");
                return;
            }
            attempted = YES;
            if (![self visit:@"trail-address" label:@"Address and controls" app:app service:vo]) return;
            if (![self expect:@"browser-inbox" label:@"Inbox" app:app after:@"trail-address"]) return;
            if (![self visit:@"browser-inbox" label:@"Inbox" app:app service:vo]) return;
            if (![self expect:@"inbox-close" label:@"Close Inbox" app:app after:@"browser-inbox"]) return;
            if (![self visit:@"inbox-close" label:@"Close Inbox" app:app service:vo]) return;
            if (![self expect:@"trail-address" label:@"Address and controls" app:app after:@"inbox-close"]) return;
            // Known browser-control transition, with VoiceOver still off.
            NSLog(@"VO_OFF_SETUP_TAP id=trail-address (reopen)");
            [[self control:app id:@"trail-address" label:@"Address and controls"] tap];
            if (![self expect:@"browser-identity" label:@"Identity" app:app after:@"trail-address-reopen"]) return;
            if (![self visit:@"browser-identity" label:@"Identity" app:app service:vo]) return;
            if (![self expect:@"identity-close" label:@"Close Identity and settings" app:app after:@"browser-identity"]) return;
            if (![self visit:@"identity-close" label:@"Close Identity and settings" app:app service:vo]) return;
            if (![self expect:@"trail-address" label:@"Address and controls" app:app after:@"identity-close"]) return;
            NSLog(@"VO_TARGETS_FOCUS_ONLY_COMPLETE activation=unsupported");
        } @finally {
            // Also try after a failed/partial enable or a failed assertion.
            if (attempted) [self disable:vo context:@"finally"];
        }
    } else {
        XCTSkip(@"Public XCUIVoiceOverService requires iOS 27.0 or later");
    }
}

// Unlike an element tap, this key chord is independent of the element's coordinates.
// Require actual target speech immediately before sending it and a new destination
// while VoiceOver is still on. Keyboard delivery is not guaranteed on Simulator.
- (void)testKeyboardActivation {
    if (@available(iOS 27.0, *)) {
        XCUIVoiceOverService *vo = XCUIDevice.sharedDevice.voiceOverService;
        NSLog(@"VO_KEY_INITIAL enabled=%d", vo.enabled);
        if (vo.enabled) { XCTSkip(@"Preserve pre-existing VoiceOver state"); return; }
        XCUIApplication *app = [[XCUIApplication alloc] initWithBundleIdentifier:@"media.hyper.seed"];
        [app activate];
        XCUIElement *destination = [self control:app id:@"open-site-cancel" label:@"Cancel"];
        XCTAssertFalse(destination.exists);
        @try {
            if (![self focus:@"trail-address" label:@"Address and controls" service:vo]) return;
            [app typeKey:@" " modifierFlags:XCUIKeyModifierControl | XCUIKeyModifierOption];
            BOOL opened = [destination waitForExistenceWithTimeout:5];
            NSLog(@"VO_KEY_RESULT id=trail-address controlOptionSpace=1 destination=%d enabled=%d", opened, vo.enabled);
            XCTAssertTrue(opened && vo.enabled, @"No observed activation of Address and controls via VO-Space");
        } @finally {
            [self disable:vo context:@"keyboard-finally"];
        }
    } else { XCTSkip(@"Requires iOS 27 or later"); }
}

- (void)testRecoverDisableVoiceOver {
    // Explicit owner-only recovery; use only when the recorded initial state was OFF.
    if (@available(iOS 27.0, *)) {
        XCUIVoiceOverService *vo = XCUIDevice.sharedDevice.voiceOverService;
        NSLog(@"VO_RECOVERY_INITIAL enabled=%d", vo.enabled);
        [self disable:vo context:@"owner-recovery"];
    } else {
        XCTSkip(@"Public XCUIVoiceOverService requires iOS 27.0 or later");
    }
}
@end
