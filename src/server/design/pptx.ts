/** Image-backed PowerPoint decks with searchable speaker notes; widescreen by default. */
import * as pptxModule from "pptxgenjs";

interface Deck {
    defineLayout(layout: { name: string; width: number; height: number }): void;
    layout: string;
    addSlide(): {
        addImage(options: { data: string; x: number; y: number; w: number; h: number }): void;
        addNotes(text: string): void;
    };
    write(options: { outputType: string; compression: boolean }): Promise<unknown>;
}

const PptxGenJS = (pptxModule as unknown as { default: new () => Deck }).default;

const EMU_PER_INCH = 914_400;
const WIDTH = 12_192_000;
const MIN_INCH = 1;

function imageMime(image: Buffer): string {
    if (
        image.length >= 8 &&
        image.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
    ) {
        return "image/png";
    }

    if (image.length >= 3 && image[0] === 0xff && image[1] === 0xd8 && image[2] === 0xff) {
        return "image/jpeg";
    }

    throw new Error("PPTX slide images must be PNG or JPEG buffers.");
}

/** Create an OPC PowerPoint ZIP. Each image fills a slide at the given aspect ratio; text goes in its notes. */
export async function pptx(
    slides: { image: Buffer; text: string }[],
    size: { width: number; height: number } = { width: 16, height: 9 },
): Promise<Buffer> {
    const scale = Math.min(WIDTH / size.width, WIDTH / size.height);
    const width = Math.round(size.width * scale);
    const height = Math.round(size.height * scale);

    if (
        size.width <= 0 ||
        size.height <= 0 ||
        !Number.isFinite(width) ||
        !Number.isFinite(height) ||
        width < EMU_PER_INCH * MIN_INCH ||
        height < EMU_PER_INCH * MIN_INCH
    ) {
        throw new Error("PPTX slide dimensions need a finite, supported aspect ratio.");
    }

    const widthIn = width / EMU_PER_INCH;
    const heightIn = height / EMU_PER_INCH;
    const deck = new PptxGenJS();

    deck.defineLayout({ name: "POCKET", width: widthIn, height: heightIn });
    deck.layout = "POCKET";

    for (const { image, text } of slides) {
        const slide = deck.addSlide();

        slide.addImage({
            data: `${imageMime(image)};base64,${image.toString("base64")}`,
            x: 0,
            y: 0,
            w: widthIn,
            h: heightIn,
        });

        if (text !== "") {
            slide.addNotes(text);
        }
    }

    const output = await deck.write({ outputType: "nodebuffer", compression: true });

    return Buffer.from(output as Uint8Array);
}
