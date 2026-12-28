# Merge & Dedupe Sheets by Data Rowan

Combine Excel and CSV files into one clean table, and remove duplicate rows without losing data. You first get a preview with the riskiest matches and the reason for each. After saving, a separate file lists every removed row with its reason.

## Try it

- "Combine these three contact lists and remove people who are in there twice."
- "Merge leads.xlsx and customers.csv. The same company can be spelled differently. Fill in missing phone numbers."
- "Which rows in this list are duplicates? Do not change anything, just show me."

## What it does

This plugin is a set of careful instructions for Claude. It holds no program: Claude writes and runs the code for your files, so it needs a place where Claude can run code.

- **Lines up columns** such as `Telephone` and `Phone`.
- **Knows the same thing written differently**, such as `+49 30 1234567` and `0049 30 1234567`.
- **Is careful.** People who share an `info@` address or a phone stay apart if their names differ. Empty values and `N/A` never make two rows the same.
- **Keeps your data as it was.** Leading zeros, long numbers and the country code `NA` are not lost.
- **Fills blanks** from the duplicates if you ask, and lists values that disagree.
- **Explains itself.** Claude is told to save each removed row in its own file, with the reason, and to check the row counts at the end.

## Your files are safe

Claude is told to only read your original files, and to save results in a new folder. The plugin itself sends nothing anywhere and collects nothing. See [PRIVACY.md](PRIVACY.md).

## Limits

- Claude can make mistakes. Read the riskiest matches and the row counts before you delete anything.
- Very large files can be too much for one chat. For those, or for scheduled runs, Data Rowan has a separate, paid service on [Apify](https://apify.com/datarowan/merge-datasets-remove-duplicates). The plugin never calls it.
- Files with a password must be saved without one first.

## Help and security reports

Open an issue at https://github.com/datarowan/data-rowan-merge-sheets/issues. Please do not post private data there.

## Licence

[PolyForm Shield 1.0.0](LICENSE): free to use, also at work. You may change and share it, but not to compete with Data Rowan's products. Made with the help of AI tools.
