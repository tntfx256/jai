# Install, update and remove

The signed download is **not released yet**. Until it is, [run JAI from source](getting-started.md#1-get-jai). The steps below are for the download once it is published.

## What you need

- A Mac with Apple silicon (M1 or later)
- macOS 13 or later. Some features, such as dictation, can need a newer version

## Install

1. From the [releases page](https://github.com/tntfx256/jai/releases), download `JAI-v<version>-mac-arm64.zip` and the file with the same name ending in `.sha256`.
2. Check the download. In Terminal, in the folder that holds both files:

   ```sh
   shasum -a 256 -c JAI-v<version>-mac-arm64.zip.sha256
   ```

   It must say `OK`. If it does not, download both files again.
3. Open the ZIP and move **JAI** to **Applications**.
4. Open JAI. macOS asks you to confirm that you want to open an app from the internet.

If macOS says it cannot check the app for malicious software, do not get around the warning. Download the files again and compare the checksum. If it still happens, [report it](troubleshooting.md#get-help).

Then [set up the empty app](getting-started.md#2-set-up-the-empty-app).

## Update

The official app checks once a day and shows **Update Available** in the Help menu. It downloads nothing. **Check for Updates Daily**, in the same menu, turns the check off.

1. Quit JAI.
2. Download the new version and check it as above.
3. Move the new **JAI** to **Applications** and replace the old one.

Your chats, settings and plugins stay, because they are [outside the app](your-data.md#where-it-is). Before a large update, [back up your data](your-data.md#back-up-and-restore).

## Remove

1. If you want to remove your data too, first follow [Delete everything](your-data.md#delete-everything).
2. Move **JAI** from **Applications** to the Trash.
