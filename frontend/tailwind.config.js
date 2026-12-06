/** @type {import('tailwindcss').Config} */
module.exports = {
    darkMode: ["class"],
    content: ["./src/**/*.{js,jsx,ts,tsx}"],
    theme: {
        extend: {
            fontFamily: {
                sans: ['IBM Plex Sans', 'sans-serif'],
                display: ['Chivo', 'sans-serif'],
                mono: ['JetBrains Mono', 'monospace'],
            },
            colors: {
                background: "hsl(var(--background))",
                foreground: "hsl(var(--foreground))",
                card: {
                    DEFAULT: "hsl(var(--card))",
                    foreground: "hsl(var(--card-foreground))"
                },
                popover: {
                    DEFAULT: "hsl(var(--popover))",
                    foreground: "hsl(var(--popover-foreground))"
                },
                primary: {
                    DEFAULT: "hsl(var(--primary))",
                    foreground: "hsl(var(--primary-foreground))"
                },
                secondary: {
                    DEFAULT: "hsl(var(--secondary))",
                    foreground: "hsl(var(--secondary-foreground))"
                },
                muted: {
                    DEFAULT: "hsl(var(--muted))",
                    foreground: "hsl(var(--muted-foreground))"
                },
                accent: {
                    DEFAULT: "hsl(var(--accent))",
                    foreground: "hsl(var(--accent-foreground))"
                },
                destructive: {
                    DEFAULT: "hsl(var(--destructive))",
                    foreground: "hsl(var(--destructive-foreground))"
                },
                border: "hsl(var(--border))",
                input: "hsl(var(--input))",
                ring: "hsl(var(--ring))",
                danger: "hsl(var(--danger))",
                highlight: "hsl(var(--highlight))",
                transit: {
                    bus: "hsl(var(--bus))",
                    "bus-fill": "hsl(var(--bus-fill))",
                    metro: "hsl(var(--metro))",
                    "metro-fill": "hsl(var(--metro-fill))",
                    "metro-green": "hsl(var(--metro-green))",
                    "metro-green-fill": "hsl(var(--metro-green-fill))",
                    "metro-red": "hsl(var(--metro-red))",
                    "metro-red-fill": "hsl(var(--metro-red-fill))",
                    train: "hsl(var(--train))",
                    "train-fill": "hsl(var(--train-fill))",
                    tram: "hsl(var(--tram))",
                    "tram-fill": "hsl(var(--tram-fill))",
                    ship: "hsl(var(--ship))",
                    "ship-fill": "hsl(var(--ship-fill))",
                    walk: "hsl(var(--walk))",
                },
            },
            borderRadius: {
                lg: "var(--radius)",
                md: "calc(var(--radius) - 2px)",
                sm: "calc(var(--radius) - 4px)"
            }
        }
    },
    plugins: [],
}
