// Globals the browser scripts get from a plain <script> tag.
interface Window {
    // hls.light.min.js, loaded by index.html.
    Hls?: typeof import('hls.js').default;
}
