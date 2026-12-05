import type { AlbumRecognition, LibrarySearchAlbumItem } from "@model";
import { musicWords, sameAlbumTitle } from "./discovery-matching";

// Words that say nothing about which album this is. Volume numbers are compared
// on their own, so "vol" and bare numbers are left out of the word overlap.
const IGNORED = new Set(["a", "an", "and", "the", "of", "for", "in", "by", "vol", "volume", "no", "cd", "cds"]);

const words = (value: string | undefined) =>
  new Set(
    musicWords(value ?? "")
      .split(" ")
      .filter((word) => word && !IGNORED.has(word) && !/^\d+$/.test(word))
  );

const volume = (value: string | undefined) => /\bvol(?:ume)?\.?\s*(\d+)/i.exec(value ?? "")?.[1];

const known = (value: string | undefined) => (value && value !== "Unknown" ? value : undefined);

/**
 * How well a library album fits what was recognised on a cover.
 *
 * Roon's search returns every album that shares a word with the query, in its
 * own order. On a classical cover the performer is shared by many albums; the
 * composer and the volume number are what tell them apart, so they count most.
 */
export function recognizedAlbumScore(item: LibrarySearchAlbumItem, recognition: AlbumRecognition): number {
  const albumTitle = known(recognition.albumTitle);
  const listed = words(`${item.title} ${item.subtitle ?? ""}`);
  const titleWords = words(item.title);
  let score = 0;

  if (albumTitle) {
    if (sameAlbumTitle(albumTitle, item.title)) score += 10;
    for (const word of words(albumTitle)) if (titleWords.has(word)) score += 1;
  }
  for (const word of words(known(recognition.composer))) if (listed.has(word)) score += 2;
  for (const word of words(known(recognition.artistName))) if (listed.has(word)) score += 1;

  const wantedVolume = volume(albumTitle);
  const listedVolume = volume(item.title);
  if (wantedVolume && listedVolume) score += wantedVolume === listedVolume ? 3 : -3;

  return score;
}

/** Best match first; albums that score the same keep Roon's order. */
export function rankRecognizedAlbums(
  items: LibrarySearchAlbumItem[],
  recognition: AlbumRecognition | undefined
): LibrarySearchAlbumItem[] {
  if (!recognition) return items;
  return items
    .map((item, index) => ({ item, index, score: recognizedAlbumScore(item, recognition) }))
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .map(({ item }) => item);
}
