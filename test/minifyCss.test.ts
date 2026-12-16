import { minifyCss } from "../webpack/minifyCss";

describe("minifyCss", () => {
    test("strips comments outside strings and removes trailing semicolons before }", () => {
        const input = `
            /* Header comment */
            .foo {
                color: red;
                /* inside rule */
                content: "/* keep comment */";
            }
        `;
        expect(minifyCss(input)).toBe('.foo{color: red;content: "/* keep comment */"}');
    });

    test("preserves calc expressions, media queries, descendant selectors, and url()", () => {
        const input = `
            @media (min-width: 100px) and (max-width: 500px) {
                .a :hover {
                    width: calc(100% - 24px);
                    background: rgba(0, 0, 0, 0.5) url("../icons/bg.svg?a=1&b=2") no-repeat;
                }
            }
        `;
        expect(minifyCss(input)).toBe(
            '@media (min-width: 100px) and (max-width: 500px){.a :hover{width: calc(100% - 24px);background: rgba(0,0,0,0.5) url("../icons/bg.svg?a=1&b=2") no-repeat}}'
        );
    });
});
