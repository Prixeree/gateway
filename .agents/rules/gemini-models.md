# Google Gemini Model Version Standards

When integrating or configuring Google Gemini API models:
1. **Deprecated Models**: Do NOT use or default to Gemini 2.x or 1.x models (`gemini-2.0-flash`, `gemini-2.0-pro`, `gemini-1.5-flash`, `gemini-1.5-pro`).
2. **Current Models**: Always use the Gemini 3.x generation:
   - `gemini-3.0-flash` (Default for fast, responsive conversational tasks and lightweight bots)
   - `gemini-3.5-flash` (Advanced reasoning with high speed)
   - `gemini-3.0-pro` (Complex tasks, heavy tool use, or long context analysis)
