package com.desiteatime.fieldassist

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Test

class LaunchEdgeTest {
    private val TOK = "A".repeat(43)

    /** Verbatim copy of the pre-diff non-demo logic in LauncherActivity.startServiceAndTwa. */
    private fun oldUrl(baseUrl: String, token: String?, deviceId: String, challenge: String): String {
        val base = baseUrl.trimEnd('/')
        return if (token != null) "$base/today" else Api.pairUrl(base, deviceId, challenge)
    }

    // --- AC1: trailing slash trimming ---

    @Test fun trimsNoSlash() {
        assertEquals("https://x/today", Launch.startUrl("https://x", false, TOK, "d", "c"))
    }

    @Test fun trimsSingleSlash() {
        assertEquals("https://x/today", Launch.startUrl("https://x/", false, TOK, "d", "c"))
    }

    @Test fun trimsMultipleSlashes() {
        assertEquals("https://x/today", Launch.startUrl("https://x///", false, TOK, "d", "c"))
        assertEquals("https://x/", Launch.startUrl("https://x///", true, null, "", ""))
    }

    @Test fun keepsPathAndInnerSlashes() {
        assertEquals("https://x/sub/path/today", Launch.startUrl("https://x/sub/path//", false, TOK, "d", "c"))
    }

    @Test fun emptyBase() {
        assertEquals("/", Launch.startUrl("", true, null, "", ""))
        assertEquals("/today", Launch.startUrl("", false, TOK, "d", "c"))
    }

    @Test fun slashOnlyBaseCollapsesToEmpty() {
        assertEquals("/", Launch.startUrl("///", true, null, "", ""))
    }

    // --- AC2: demo ignores token ---

    @Test fun demoNullToken() {
        assertEquals("https://x/", Launch.startUrl("https://x", true, null, "d", "c"))
    }

    @Test fun demoEmptyToken() {
        assertEquals("https://x/", Launch.startUrl("https://x", true, "", "d", "c"))
    }

    @Test fun demoPresentToken() {
        assertEquals("https://x/", Launch.startUrl("https://x//", true, TOK, "d", "c"))
    }

    @Test fun demoWithEmptyDeviceAndChallengeAsCalledByActivity() {
        // LauncherActivity passes ("", "") in demo mode; must not reach pairUrl.
        assertEquals("http://localhost:3001/", Launch.startUrl("http://localhost:3001", true, null, "", ""))
    }

    // --- AC3: token -> /today ---

    @Test fun tokenGoesToday() {
        assertEquals("https://x/today", Launch.startUrl("https://x", false, TOK, "d", "c"))
    }

    @Test fun anyNonNullTokenGoesToday() {
        // Old code checked only != null, not token format.
        assertEquals("https://x/today", Launch.startUrl("https://x", false, "garbage", "d", "c"))
    }

    // --- AC4: no token -> pairUrl with trimmed base ---

    @Test fun nullTokenPairsWithTrimmedBase() {
        assertEquals(Api.pairUrl("https://x", "dev", "chal"), Launch.startUrl("https://x//", false, null, "dev", "chal"))
        assertEquals("https://x/app/pair?device=dev&challenge=chal", Launch.startUrl("https://x//", false, null, "dev", "chal"))
    }

    @Test fun nullTokenEncodesDeviceAndChallenge() {
        assertEquals(
            "https://x/app/pair?device=a%26b&challenge=c%3Dd",
            Launch.startUrl("https://x/", false, null, "a&b", "c=d"),
        )
    }

    @Test fun nullTokenEmptyDeviceAndChallenge() {
        assertEquals("https://x/app/pair?device=&challenge=", Launch.startUrl("https://x", false, null, "", ""))
    }

    // --- AC5: empty token matches old `id.token != null` (empty is non-null -> /today) ---

    @Test fun emptyTokenGoesTodayLikeOldCode() {
        assertEquals("https://x/today", Launch.startUrl("https://x/", false, "", "d", "c"))
        assertEquals(oldUrl("https://x/", "", "d", "c"), Launch.startUrl("https://x/", false, "", "d", "c"))
    }

    @Test fun blankTokenGoesTodayLikeOldCode() {
        assertEquals(oldUrl("https://x", "  ", "d", "c"), Launch.startUrl("https://x", false, "  ", "d", "c"))
    }

    // --- AC6: non-demo unchanged vs pre-diff logic ---

    @Test fun nonDemoMatchesOldLogicAcrossMatrix() {
        val bases = listOf("", "/", "https://x", "https://x/", "https://x///", "http://10.0.2.2:3001/", "https://x/a/")
        val tokens = listOf(null, "", " ", TOK)
        val ids = listOf("" to "", "d" to "c", "a&b c" to "c=d/+")
        for (b in bases) for (t in tokens) for ((d, c) in ids) {
            assertEquals("base=$b token=$t", oldUrl(b, t, d, c), Launch.startUrl(b, false, t, d, c))
        }
    }

    // --- AC7: Gradle demoMode default ---

    @Test fun buildConfigDemoDefaultsFalse() {
        // Holds for the standard test command (no -PdemoMode). Fails by design if run with -PdemoMode=true.
        assertFalse(BuildConfig.DEMO)
    }
}
