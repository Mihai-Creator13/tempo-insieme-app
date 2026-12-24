# Collegare davvero i telefoni con Supabase

Questa app usa Supabase per account email/password, invito famiglia, chat, sessioni e aggiornamenti in tempo reale. Ogni persona usa il proprio account; il codice invito collega un solo profilo figlio a un profilo genitore.

## Configurazione

1. Crea un progetto su [supabase.com](https://supabase.com/) e attendi che sia pronto.
2. Nel progetto apri **SQL Editor**, incolla ed esegui tutto `supabase/schema.sql`.
3. I valori **Project URL** e chiave **publishable** che hai fornito sono già impostati in `supabase-config.js`. Una publishable key (o la vecchia chiave `anon`) è adatta al browser.
4. In GitHub abilita **Settings → Pages → Build and deployment → Source → GitHub Actions** e aspetta che il workflow pubblichi il sito.
5. In Supabase apri **Authentication → URL Configuration** e imposta il **Site URL** all’indirizzo GitHub Pages mostrato nelle impostazioni del repository. Aggiungi lo stesso indirizzo, seguito da `*`, tra i **Redirect URLs**.
6. Apri il sito HTTPS su entrambi i telefoni. Il genitore si registra come **Genitore** e condivide il codice invito mostrato nell’app; l’altro telefono si registra come **Figlio/a** con quel codice.

Per il primo test, imposta Supabase Auth in modo da richiedere la conferma email solo se la famiglia può completarla: dopo la conferma, accedi di nuovo con lo stesso account per concludere il collegamento. Le password restano gestite da Supabase.

## Sicurezza e limiti

- Nel browser è prevista solo la chiave **publishable** (o la vecchia `anon`), che è pubblica per definizione. Non inviare o inserire mai una chiave `service_role` o `secret` nel sito: concede privilegi amministrativi.
- Le tabelle hanno Row Level Security. Le operazioni di creazione famiglia, invito, approvazione e timer passano da funzioni SQL che controllano il ruolo.
- La chat e gli aggiornamenti di sessione arrivano in tempo reale mentre le app sono connesse. Lo schema abilita `pg_cron` per verificare il limite ogni minuto anche se l’app è chiusa. L’avviso resta nella chat e appare quando il genitore riapre l’app.
- La notifica push al telefono, anche con entrambi i browser chiusi, richiede ancora un servizio push/Edge Function configurato.
- Il rilevamento opzionale usa MediaPipe nel browser e stima solo se vede un volto; video e landmarks non vengono salvati né mandati a Supabase. Non è riconoscimento oculare, non dimostra che la persona guardi Fortnite e non può controllare le altre app dell’iPhone. Il timer non viene messo in pausa automaticamente sulla base del volto.
- I profili sono pensati per essere configurati con un genitore; prima di attivare la fotocamera, chiedere il consenso della persona e usare l’app insieme.
