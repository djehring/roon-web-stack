import type { AlbumRecognition, LibrarySearchAlbumItem } from "@model";
import { rankRecognizedAlbums } from "./recognized-album-ranking";

const album = (title: string, subtitle = "Ana-Marija Markovina"): LibrarySearchAlbumItem => ({
  title,
  subtitle,
  item_key: title,
});

// Roon's order for "Ana-Marija Markovina Complete Solo Piano Works, Vol 1":
// every Markovina album shares words with the query, and Fanny Hensel's is far down.
const markovina = [
  album("C.P.E. Bach: The Complete Works for Piano Solo, Vol. 17"),
  album("Mendelssohn: Complete Works for Piano Solo"),
  album("C.P.E. Bach: The Complete Works for Piano Solo, Vol. 13"),
  album("C.P.E. Bach: The Complete Works for Piano Solo, Vol. 1"),
  album("Fanny Mendelssohn Hensel: Complete Solo Piano Works, Vol. 1"),
];

const titles = (items: LibrarySearchAlbumItem[]) => items.map((item) => item.title);

describe("rankRecognizedAlbums", () => {
  it("puts the composer's volume first when the performer has many similar albums", () => {
    const recognition: AlbumRecognition = {
      albumTitle: "Complete Solo Piano Works, Vol. 1",
      artistName: "Ana-Marija Markovina",
      composer: "Fanny Mendelssohn Hensel",
      confidence: "high",
    };
    expect(titles(rankRecognizedAlbums(markovina, recognition))[0]).toBe(
      "Fanny Mendelssohn Hensel: Complete Solo Piano Works, Vol. 1"
    );
  });

  it("prefers the matching volume even without a composer", () => {
    const recognition: AlbumRecognition = {
      albumTitle: "C.P.E. Bach: The Complete Works for Piano Solo, Vol. 13",
      artistName: "Ana-Marija Markovina",
      confidence: "high",
    };
    expect(titles(rankRecognizedAlbums(markovina, recognition))[0]).toBe(
      "C.P.E. Bach: The Complete Works for Piano Solo, Vol. 13"
    );
  });

  it("ranks a different volume of the same series below one that does not name a volume", () => {
    const recognition: AlbumRecognition = {
      albumTitle: "Complete Solo Piano Works, Vol. 2",
      artistName: "Ana-Marija Markovina",
      composer: "Felix Mendelssohn",
      confidence: "medium",
    };
    const ranked = titles(rankRecognizedAlbums(markovina, recognition));
    expect(ranked.indexOf("Mendelssohn: Complete Works for Piano Solo")).toBeLessThan(
      ranked.indexOf("Fanny Mendelssohn Hensel: Complete Solo Piano Works, Vol. 1")
    );
  });

  it("keeps Roon's order when recognition says nothing that separates the albums", () => {
    const recognition: AlbumRecognition = { albumTitle: "Unknown", artistName: "Unknown", confidence: "low" };
    expect(rankRecognizedAlbums(markovina, recognition)).toEqual(markovina);
    expect(rankRecognizedAlbums(markovina, undefined)).toEqual(markovina);
  });

  it("keeps an exact title ahead of albums that only share its words", () => {
    const items = [album("Kind of Blue (Legacy Edition)", "Miles Davis"), album("Kind of Blue", "Miles Davis")];
    const recognition: AlbumRecognition = { albumTitle: "Kind of Blue", artistName: "Miles Davis", confidence: "high" };
    expect(titles(rankRecognizedAlbums(items, recognition))[0]).toBe("Kind of Blue");
  });
});
