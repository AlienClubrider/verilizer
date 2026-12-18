// Tiny DOM helpers for the views.
export { esc } from "../core/format.js";

/** @param {string} s @param {ParentNode} [root] @returns {any} */
export const $ = (s, root = document) => root.querySelector(s);
/** @param {string} s @param {ParentNode} [root] @returns {any[]} */
export const $$ = (s, root = document) => [...root.querySelectorAll(s)];

export const icon = (name, style) => `<svg class="i"${style ? ` style="${style}"` : ""}><use href="#i-${name}"/></svg>`;

export const reduceMotion = () => matchMedia("(prefers-reduced-motion: reduce)").matches;
export const isPhone = () => matchMedia("(max-width:760px)").matches;

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const frame = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(undefined))));
