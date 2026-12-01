/** `git format-patch` output: preamble, a binary file, then a text file with a secret. */
export const formatPatch = `From 1234567890abcdef1234567890abcdef12345678 Mon Sep 17 00:00:00 2001
From: Dev <dev@example.com>
Date: Tue, 14 Oct 2026 10:00:00 +0000
Subject: [PATCH] Add logo and config

---
 logo.png      | Bin 0 -> 68 bytes
 src/config.ts | 2 +-
 2 files changed, 1 insertion(+), 1 deletion(-)

diff --git a/logo.png b/logo.png
new file mode 100644
index 0000000..1111111
Binary files /dev/null and b/logo.png differ
diff --git a/src/config.ts b/src/config.ts
index 2222222..3333333 100644
--- a/src/config.ts
+++ b/src/config.ts
@@ -1,1 +1,1 @@
-export const key = "";
+export const key = "AKIAABCDEFGHIJKLMNOP";
-- 
2.43.0
`;
