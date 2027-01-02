import { expect, it } from "vitest";
import { pictureName } from "../ui/chat/copy-picture.js";

const bytes = (text: string) => Uint8Array.from(text, (c) => c.charCodeAt(0));

it("keeps a picture's own file name and gives a nameless one the ending of its bytes", () => {
  const png = bytes("\x89PNG\r\n\x1a\n");
  expect(pictureName("/home/a/uploads/1/Board v2.png", png)).toBe("Board v2.png");
  expect(pictureName("C:\\shots\\one.jpeg", png)).toBe("one.jpeg");
  expect(pictureName(undefined, png)).toBe("Picture.png");
  expect(pictureName("Image", bytes("\xff\xd8\xff\xe0"))).toBe("Image.jpg");
  expect(pictureName("", bytes("RIFF\x01\x02\x03\x04WEBP"))).toBe("Picture.webp");
  expect(pictureName("", bytes("unknown"))).toBe("Picture");
});
