# Receipt capture

Use only the [verification launch](../SKILL.md) and invented receipts. Open
`/?addReceipt=1` as an owner, admin or member with Edit transactions. Without Edit
transactions the entry should not appear. The standalone entry does not add inbox navigation.

1. At 390×844, choose **Take photo** on a secure origin. Frame one receipt, take a shot,
   retake, then use it. The advisory light and sharpness checks must never prevent Use anyway.
   Check the camera indicator goes out during review, on leaving the tab, and after Cancel.
   Return to the tab or rotate the phone: the live guide should remain available.
2. Switch to **Long receipt** before the first shot. Both modes stay visible after a section.
   Switch to One photo, keep the sections, then separately confirm a discard and check the new draft is empty. Include the store name in section 1;
   repeat the bottom two lines of each photo at the top of the next. Review three sections,
   move one up/down, retake the middle one, remove/re-add the last. Check both ends before
   **Done, use 1 receipt**. Dismissing review must keep the photos until you confirm discard. Reopen the saved receipt through its signed-in API: one receipt,
   three pictures in the final order. Do not change any live data or connection settings.
3. Repeat over plain HTTP from another device (or a non-loopback HTTP hostname). Open camera
   must offer the rear-camera file input; check each photo and the previous-section strip.
   Refuse live camera permission on a secure origin: Safari/Chrome help, native camera and
   Photos should still be available. The browser or OS controls the actual camera picker.
4. At 1440×900, drop or choose JPEG, PNG, WebP, HEIC or PDF files. No camera action appears.
   Select two files to combine, separate and recombine; leave a third separate. No upload should start before Add.
   Add them and verify progress beside each group, followed by two saved receipts.
   Try a duplicate and check that Ledger does not report it as newly added.
5. Repeat in the other theme. Check sheets, review controls and the success toast.

`node e2e/receipt-capture.cjs /absolute/verification-evidence /absolute/new-output` runs the
browser journey on **a fresh verify-ledger instance from this checkout**. It uses a local
Chrome install and optional `playwright-core` (install in a scratch npm prefix and set
`NODE_PATH` to its `node_modules`). It creates sample receipts and screenshots; clean the
launch afterwards. Its fake video device and file chooser do not establish physical camera
handoff, focus, torch support, or real-phone image quality. Verify those on iPhone Safari
and Android Chrome with printed, made-up receipts over HTTPS and HTTP.
