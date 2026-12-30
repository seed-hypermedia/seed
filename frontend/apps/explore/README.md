# Hypermedia Explorer

Browse the data on the Hypermedia network

## Development

### Prerequisites

- Node.js (v22+)
- pnpm

### Setup

1. Install dependencies, from the project root:

   ```bash
   pnpm install
   ```

2. Start the development server:

   ```bash
   pnpm explore
   ```

3. Build for production:
   ```bash
   pnpm explore:build
   ```

## Environment Variables

The app uses the following environment variables:

- `VITE_PUBLIC_EXPLORE_API_HOST`: The default API host URL (defaults to http://localhost:3000)

You can customize these by creating a `.env` file in the root directory.

## Settings

The app includes a settings panel accessible via the gear icon in the lower left corner. You can configure:

- Explore API Host: The URL of the API server

```
pnpm install
pnpm explore
```

## Deploy

```
pnpm install
pnpm explore:build
# the build is in frontend/apps/explore/dist
```
