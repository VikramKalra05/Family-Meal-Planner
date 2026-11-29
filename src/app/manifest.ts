import type { MetadataRoute } from "next";

export default function manifest(): MetadataRoute.Manifest {
  return {
    name: "Family Meal Planner",
    short_name: "MealPlanner",
    description:
      "AI-powered personalized nutrition for the whole household — plans, pantry, shopping and cooking.",
    start_url: "/",
    display: "standalone",
    share_target: {
      action: "/recipes/from-reel",
      method: "GET",
      params: { title: "title", text: "text", url: "url" },
    },
    background_color: "#fffbeb",
    theme_color: "#34d399",
    icons: [
      {
        src: "/icons/icon-192.png",
        sizes: "192x192",
        type: "image/png",
        purpose: "any",
      },
      {
        src: "/icons/icon-512.png",
        sizes: "512x512",
        type: "image/png",
        purpose: "any",
      },
      {
        src: "/icons/icon-maskable.png",
        sizes: "512x512",
        type: "image/png",
        purpose: "maskable",
      },
      {
        src: "/icons/icon.svg",
        sizes: "any",
        type: "image/svg+xml",
        purpose: "any",
      },
    ],
    shortcuts: [
      {
        name: "Today",
        short_name: "Today",
        url: "/",
        icons: [{ src: "/icons/icon-192.png", sizes: "192x192" }],
      },
      {
        name: "Week planner",
        short_name: "Week",
        url: "/week",
        icons: [{ src: "/icons/icon-192.png", sizes: "192x192" }],
      },
      {
        name: "Gym workout",
        short_name: "Gym",
        url: "/gym",
        icons: [{ src: "/icons/icon-192.png", sizes: "192x192" }],
      },
    ],
  };
}
