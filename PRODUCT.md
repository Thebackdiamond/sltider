# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Users

Today the only user is the owner. The intended wider audience is people looking for a better route planner than sl.se. Phones come first.

## Product Purpose

SL Sök is a search, departures, trip planner and nearby-stops app for Stockholm public transit (SL). It exists to be easier to use and more efficient than the official offering. Success means finding the right stop despite an imprecise query, and getting to the departure or route with less effort.

## Positioning

Forgiving stop search: curated nicknames and landmarks, matching without å/ä/ö, and locality shown to tell same-named stops apart.

## Operating Context

- Three workflows: departures for a stop, trip planning between stops, and nearby stops as a map or list.
- Favorites, recent searches, departure alerts and the last station are stored on the device (`localStorage`). There are no accounts and no database.
- Alerts use the browser Notification API. Nearby stops use browser geolocation. Alerts only work while the app is open.

## Capabilities and Constraints

- Data comes from the keyless Trafiklab APIs (SL Transport v1, SL Journey Planner v2) through a FastAPI proxy.
- The interface text is currently Swedish and the theme is currently dark. Neither was confirmed as binding for future design work.
- Backlog in `memory/PRD.md`: offline mode with a service worker, and a commuter clock with daily route alerts.

## Evidence on Hand

Live SL data and the working app. There are no testimonials, usage figures or comparisons with sl.se; do not claim any.

## Product Principles

- Forgive imprecise input.
- Reach the answer in as few steps as possible.
- Design for a phone first.
- Make same-named or similar results easy to tell apart.

## Accessibility & Inclusion

Required standard: WCAG 2.2 AA.
