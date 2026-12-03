# Contributing to Video Dubbing

Thank you for your interest in contributing to **Video Dubbing**!

## Development Setup

1. Fork and clone the repository:
   ```bash
   git clone https://github.com/rajkotpodman/video-dubbing.git
   cd video-dubbing
   ```
2. Install dependencies:
   ```bash
   npm install
   ```
3. Start the app in development mode:
   ```bash
   npm run dev
   ```

## Before Submitting a Pull Request

1. Run TypeScript typechecking across all workspaces:
   ```bash
   npm run typecheck
   ```
2. Run relevant unit tests (e.g., `npm run test:renderer`, `npm run test:engines`).
3. Format your changes if needed:
   ```bash
   npm run format
   ```
4. Ensure no API keys, `.env` files, or local machine paths are included in your commits.

## Pull Request Guidelines

- Keep PRs focused and well-scoped.
- Describe the problem, your solution, and how you tested it.
- Reference any related issues in the PR description.
