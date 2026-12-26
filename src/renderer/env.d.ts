/// <reference types="vite/client" />

// Style imports are handled by Vite, not TypeScript.
declare module '*.css' {
  const content: string
  export default content
}
