/** CSS Modules class-map declarations for the tsdown inline pipeline. */
declare module '*.module.css' {
  const classes: Record<string, string>
  export default classes
}

/** Plain CSS side-effect imports (xterm's stylesheet) inline through the same pipeline. */
declare module '*.css' {
  const css: string
  export default css
}
