# Privacy policy — AI Content Badges

AI Content Badges is a Firefox add-on by Dirk Peters (https://github.com/3Fish/ai-content-alert).
The author runs **no server** for this add-on and **receives no data** from it: no analytics, no telemetry, no accounts, no ads.

## What happens on your device
- The add-on reads the text, images and videos of the pages you visit to estimate whether they were made by AI.
  By default this analysis runs **entirely on your device** with on-device models.
- Results are stored **on your device only** (IndexedDB) for 30 days, so the same content is not analysed twice.
  They are keyed by a SHA-256 fingerprint of the content; web addresses are stored only as SHA-256 hashes.
  You can delete them in the options ("Delete cache"); uninstalling the add-on removes them.
- Settings, including any request headers you enter for a remote detector (for example an access token), are stored
  unencrypted in your Firefox profile, like all add-on settings.

## Network connections the add-on makes
1. **Downloading page images and video metadata.** To analyse an image the add-on downloads it from the same address the page
   uses, with your cookies, as the page itself does. For a video file it downloads only the parts that can hold Content
   Credentials (the file's metadata boxes, via partial downloads), or a manifest the server links to. Nothing is sent anywhere else.
2. **YouTube's own AI label.** On a YouTube video page the add-on asks YouTube, as the YouTube page itself does, for that
   video's details in English (`www.youtube.com/youtubei/v1/next`, with the video ID, without your cookies), to read whether
   YouTube labels the video "Made with AI". This request goes only to YouTube, which already knows which video you are watching.
3. **Model downloads from Hugging Face** (`huggingface.co` and its file storage). On first use and once a day for update checks,
   the add-on downloads model files. These requests contain **no page content and no browsing data**; as with any download,
   Hugging Face sees your IP address and the model being downloaded. You can turn off the daily update check in the options.
4. **Remote detectors — only if you set one up.** You can add your own detection server in the options. Nothing is sent to it until
   **you allow it in Firefox's own permission prompt**:
   - *Website content*: the text, image, or a screenshot of the visible video frame that is being checked is sent to the address you entered.
   - *Browsing activity*: only for detectors whose request contains `{{image_url}}`, the image's web address is sent as well.

   The add-on sends this data only to the server you configured. The author does not operate, see or control such servers;
   what happens to the data there is decided by whoever runs that server. You can withdraw the permission at any time in
   `about:addons` → AI Content Badges → Permissions and data, or remove the detector. The "Test" button sends only a built-in
   sample text or a generated image, never page content.

## No other sharing
The add-on does not sell, share or transfer data to the author or any third party other than the servers described above.

## Contact
Questions: open an issue at https://github.com/3Fish/ai-content-alert/issues
