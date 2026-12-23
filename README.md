# SL Sök

Sök hållplatser, se avgångar, planera resor och hitta hållplatser i närheten i Stockholms kollektivtrafik (SL). Byggd för mobilen i första hand, på svenska och engelska.

## Funktioner

- **Förlåtande sökning:** smeknamn och landmärken, fungerar utan å/ä/ö.
- **Avgångar** med störningar, favoriter, senaste sökningar och avgångsaviseringar.
- **Reseplanerare** mellan hållplatser, adresser och platser, med sparade resor och vardagspåminnelser.
- **I närheten** som karta eller lista.
- **Fordon i realtid** på kartan för en avgång eller en hel linje.
- Kan installeras som app. Aviseringar och påminnelser fungerar bara medan appen är öppen.

Inga konton och ingen databas: allt du sparar ligger i webbläsaren (`localStorage`).

## Kom igång

Backend (FastAPI):

```bash
cd backend
pip install -r requirements.txt
uvicorn server:app --reload --port 8000
```

Frontend (React, Yarn 1), i en annan terminal:

```bash
cd frontend
yarn install
yarn start        # http://localhost:3000
```

`frontend/.env.development` pekar redan på `http://localhost:8000`.

## Miljövariabler

| Variabel | Var | Beskrivning |
|----------|-----|-------------|
| `TRAFIKLAB_RT_KEY` | `backend/.env.local` eller Vercel | Nyckel till Trafiklabs GTFS Regional Realtime. Utan den är fordonspositioner avstängda; resten fungerar. |
| `CORS_ORIGINS` | `backend/.env` | Tillåtna ursprung, kommaseparerade. |
| `STATIC_GTFS_URL` | backend (valfri) | Annan källa för statisk GTFS. |
| `REACT_APP_BACKEND_URL` | `frontend/.env.development` | Backendens adress. Utan den används `/_/backend` på samma domän. |
| `TRAFIKLAB_STATIC_KEY` | GitHub-hemlighet | Används av `static-gtfs.yml` för att hämta tidtabellen. |

## Tester

```bash
cd frontend && yarn test --watchAll=false
cd backend && pip install pytest && pytest
```

## Data

Sökning, avgångar och resor kommer från Trafiklabs öppna API:er (SL Transport, SL Journey Planner och SL Deviations), som inte kräver nyckel. Spårdragningar för tåg, tunnelbana och spårvagn kommer från OpenStreetMap (© OpenStreetMaps bidragsgivare), liksom kartbilderna.

Statisk GTFS hämtas två gånger om dagen av en GitHub Action och publiceras som en release, eftersom Trafiklab bara tillåter ett fåtal nedladdningar per dag. Kör den inte för att testa.

## Driftsättning

Vercel, konfigurerat i `vercel.json`: frontend på `/`, backend på `/_/backend`, region `arn1` (Stockholm).

## Underhåll

- `python backend/tools/build_rail_lines.py` bygger om spår och stationer när linjer ändras.
- `python backend/tools/check_blue_buses.py` kontrollerar listan över blåbussar (körs även varje månad av GitHub Actions).
