# Merge & Dedupe Sheets by Data Rowan

Combine Excel and CSV files into one clean table, and remove duplicate rows without losing data. You first get a preview with the riskiest matches and the reason for each. After saving, a separate file lists every removed row with its reason.

## Try it

- "Combine these three contact lists and remove people who are in there twice."
- "Merge leads.xlsx and customers.csv. The same company can be spelled differently. Fill in missing phone numbers."
- "Which rows in this list are duplicates? Do not change anything, just show me."

## What it does

- **Knows the same thing written differently.** `https://www.example.com/?utm_source=ads` is `example.com`. `Example Bakery Inc.` is `EXAMPLE BAKERY`. `+49 30 1234567` is `0049 30 1234567`.
- **Is careful.** `Store 12` and `Store 13` stay apart. Rows with an empty value, `N/A` or `000-000-0000` are never merged because of it. People who share a phone number or an `info@` address stay apart if a name column shows different names. If the program does not know the column, it warns you.
- **Finds typing mistakes** in names, if you ask for it.
- **Fills blanks** from the duplicates, and lists values that disagree and text such as `none` that was replaced. `NA` in a country or code column is kept.
- **Lines up columns** such as `Company Name` and `company_name`.
- **Explains itself.** Each removed row is saved in its own file with the reason.

It reads .xlsx, .csv, .tsv, .txt, .json and .jsonl files, and writes .xlsx, .csv, .json or .jsonl.

## Your files are safe

- Your original files are only read, never changed.
- Results go into a new folder. If the name is taken, another name is used. Nothing is overwritten.
- The script works where Claude runs it: on your computer, or in the session's sandbox. It opens no network connection, uploads nothing, collects nothing and starts no other program. See [PRIVACY.md](PRIVACY.md).

## What it runs

One script, `skills/merge-and-dedupe-sheets/scripts/merge-sheets.mjs`, and the readable source files beside it in `engine/`. It installs nothing and has no dependencies, hooks, connectors or background tasks.

It needs Node.js 20.15, 22.2 or newer.

## Limits

- 50 files, 100 MB and 200,000 rows together. For larger files or scheduled runs, Data Rowan also has a separate, paid service on [Apify](https://apify.com/datarowan/merge-datasets-remove-duplicates); the plugin never calls it, and mentions it only if you go over a limit or ask for a schedule.
- A run stops with a message after 90 seconds, and writes nothing. This can happen when you look for typing mistakes with a loose setting in 50,000 rows or more.
- The result has values only. Formulas become their last saved results, and colours, charts and column widths are not copied.
- Old `.xls` files and files with a password must be saved as `.xlsx` first.
- No matching is perfect. Read the riskiest matches in the preview before you delete anything.

## Problems

- **"This needs Node.js":** install the current version from nodejs.org.
- **Strange column names such as `column_3`:** the names are not in the first row. Say which row holds them.
- **Wrong rows were merged:** ask for a second column that must also be the same, such as city.

## Help and security reports

Open an issue at https://github.com/datarowan/data-rowan-merge-sheets/issues. Please do not post private data there.

## Licence

[PolyForm Shield 1.0.0](LICENSE): free to use, also at work. You may change and share it, but not to compete with Data Rowan's products. Made with the help of AI tools.
