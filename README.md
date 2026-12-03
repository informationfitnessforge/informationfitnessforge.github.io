# fitnessforge.online

Static site for Fitness Forge, hosted on GitHub Pages from `main` (repo `informationfitnessforge/informationfitnessforge.github.io`).

- `index.html`: home page
- `forge/`, `about/`, `contact/`: the other pages (each repeats the shared header and footer)
- `testimonials/`: client testimonials; one featured quote for now (`.quote-feature`), switch to the `.quotes` grid once there are several
- `forge.js`: the goals, consultations, add-ons and prices (edit `GOALS` / `ADDONS` to change offerings), and the "Send Word to the Forge" form, which sends to the Supabase function below, with Web3Forms as the backup (free; key in `FORM_KEY`, set up under information.fitness.forge@gmail.com)
- `site.js`: footer year and current-page highlight in the menu
- `contact.js`: the Contact page message form (also sends through Web3Forms)
- `styles.css`: styles

When you change `styles.css`, `site.js` or `forge.js`, bump the `?v=` number on their links in every page. GitHub Pages lets browsers cache files for 10 minutes, so without it a visitor can get a new page with an old script.
- `CNAME`: custom domain for GitHub Pages

## Plans and new-client forms

All accounts are under information.fitness.forge@gmail.com.

- **Supabase** project "Fitness Forge" (`oonmhcgaqirsyugorsde`, free plan) runs the Edge Function `send-plan` (`supabase/functions/send-plan/index.ts`, deployed by pasting it into the dashboard editor, with "Verify JWT" off). For every plan it emails the inbox; for First-time clients it also emails them the DocuSeal signing link. Plans are saved in `plan_requests` (`supabase/schema.sql`; Row Level Security on, only the function can read it). Its secret `RESEND_API_KEY` is set in the dashboard.
- **Resend** sends the emails from `hello@fitnessforge.online` (domain verified with DNS records at Namecheap; replies go to the Gmail).
- **DocuSeal** template "New Client Forms" holds the five forms; signed copies go to the Gmail. Link: https://docuseal.com/d/mrt1gH2r2h9e1A (also in `forge.js` and the function).
- **Billing statement:** every plan email to the inbox carries Adam's Client Billing Statement, filled in by `supabase/functions/send-plan/billing.js` from what the client picked (monthly items pro-rated by week of the month, one-off items in full, lowest price of a range, $25 first-time discount off the total). The fields stay editable. The blank template is `billing-statement.pdf` in the private Storage bucket `templates`; it isn't in this repo because it shows the e-Transfer security answer. The function's files are deployed by pasting `index.ts` and `billing.js` into the dashboard editor.
- **Promo codes** live in the private table `promo_codes` (`supabase/promo_codes.sql`): add, change or untick `active` in Supabase -> Table Editor; no website change needed. Each row has `percent_off` and/or `amount_off`, and an optional `ends_on`. The tally's Apply button asks the function (`action: "promo"`), and the function checks the code again when the plan arrives. Codes come off after the first-time discount, and the total never goes below $0. Current code: `FORGEALEX` (100% off).
- If the function can't be reached, the site sends the plan through Web3Forms and the email asks the Forge to forward the forms link.
- Free Supabase projects pause after about a week without activity. `.github/workflows/keep-awake.yml` pings the function twice a week. GitHub stops scheduled workflows after 60 days without commits; re-enable it under Actions if that happens. If the project does pause, restore it from the Supabase dashboard.

## The Forge app (`app/`)

Clients sign in at `fitnessforge.online/app/` (not linked from the site yet) to log the workout Adam gave them and their weight; Adam sees every client and can leave a note on any workout or weigh-in. It can be added to a phone's home screen (`manifest.webmanifest`, `icon-*.png`).

- **Sign-in** is Supabase Auth, invitation only: Supabase -> Authentication -> Users -> Add user -> Send invitation. The invite and password-reset emails go through Resend (Authentication -> Emails -> SMTP Settings). New sign-ups are turned off.
- **Data** is in `supabase/app.sql`: `profiles` (one per account, with `role` client / coach / admin and `unit` lb / kg), `plans` (the workout; everyone gets `full-body-a` for now), `workouts`, `weigh_ins`. Row Level Security lets clients see only their own entries; coaches and admins see everyone's and leave notes through `set_note`.
- **Make someone the Forgemaster or an admin** in Supabase -> SQL Editor: `update public.profiles set role = 'coach' where email = '...';`
- `app.js` holds the project's publishable key, which is meant to be public: the database rules decide what it can do. When you change `app.js` or `app.css`, bump their `?v=` in `app/index.html`.
- `preview/app/` is the older clickable mockup with sample data.

## Photos

Free to use: openly licensed via Wikimedia Commons, or under the Unsplash license (all credited in the site footer):

| File | Source | License |
|---|---|---|
| `hero-fire.jpg` | [Closeup of raging flames in a large bonfire](https://commons.wikimedia.org/wiki/File:Closeup_of_raging_flames_in_a_large_bonfire._-_Flickr_-_shixart1985.jpg), Nenad Stojkovic | CC BY 2.0 |
| `goal-weight.jpg` | [Healthy meal planning with fresh fruits and vegetables](https://commons.wikimedia.org/wiki/File:Healthy_meal_planning_with_fresh_fruits_and_vegetables_in_a_bright_kitchen_setting.jpg), Nenad Stojkovic | CC BY 2.0 |
| `goal-run.jpg` | [Woman running in golden hour light](https://unsplash.com/photos/woman-running-in-golden-hour-light-a6FHROHuQ9o), McCarthy Beckan | Unsplash License |
| `goal-strength.jpg` | [Marines' voices echo, prompt new gym hours](https://commons.wikimedia.org/wiki/File:Marines%27_voices_echo,_prompt_new_gym_hours_150927-M-AI083-067.jpg), Lance Cpl. Jason Jimenez, USMC | Public domain |
| `goal-split.jpg` | Two photos joined with a diagonal seam: [Bowl of vegetable salads](https://unsplash.com/photos/bowl-of-vegetable-salads-IGfIGP5ONV0), Anna Pelzer; [Man lifting weights in a gym](https://unsplash.com/photos/man-lifting-weights-in-a-gym-80DPifHVF-Y), Ramy Mamdouh | Unsplash License |
| `goal-other.jpg` | [Blacksmith's fire](https://commons.wikimedia.org/wiki/File:Blacksmith%27s_fire_(30148481152).jpg), David Whelan | CC0 |
| `about-anvil.jpg` | [Vintage smith's workshop - 0158](https://commons.wikimedia.org/wiki/File:Vintage_smith%27s_workshop_-_0158.jpg), Jorge Royan | CC BY-SA 3.0 |
