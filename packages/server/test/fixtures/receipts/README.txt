Fixtures are synthetic. target-clean.png and target-blurred.jpg are drawn receipts with invented data;
the .txt files are the real Tesseract output for them; sample.heic is target-clean.png encoded to HEIC
with ImageMagick (magick target-clean.png -resize 600x -strip -quality 60 sample.heic), so it carries no
third-party photo.
image-only.pdf is target-clean.png at half size as a PDF page with no text layer (magick target-clean.png -resize 50% -compress jpeg -quality 40 image-only.pdf).
