// Tools over Almanac, for members of one organization (ALMANAC_ORG_ID).
import { z } from 'zod';
import { callAlmanac } from './actions.js';

const REFUSED = {
  content: [{ type: 'text', text: 'Almanac is only available to members of the organization it is shared with.' }],
  isError: true,
};

export function registerAlmanacTools(server, { accessibleOrgIds }) {
  const answer = async (payload) => {
    const orgId = process.env.ALMANAC_ORG_ID;
    if (!orgId || !accessibleOrgIds.includes(orgId)) return REFUSED;
    try {
      const reply = await callAlmanac(payload);
      return { content: [{ type: 'text', text: JSON.stringify(reply.error ? reply.error : reply) }], ...(reply.error && { isError: true }) };
    } catch (error) {
      console.error('almanac failed:', error);
      return { content: [{ type: 'text', text: `Almanac could not be read: ${error.message}` }], isError: true };
    }
  };

  server.registerTool(
    'list_almanac_tables',
    {
      title: 'List Almanac datasets',
      description:
        'What Almanac holds: public datasets about the Philippines, mostly Western Visayas (market prices, weather, ' +
        'farm census, poverty, public works contracts, colleges, wages). Returns each table with its columns, ' +
        'publisher, cautions, row count and build time, and what is left out. Call this before query_almanac. ' +
        'This is not the farm\'s own records: for what was actually paid, use search_prices.',
      inputSchema: {},
    },
    async () => answer({ action: 'catalog' })
  );

  server.registerTool(
    'query_almanac',
    {
      title: 'Query Almanac',
      description:
        'Run one read-only SQLite SELECT on Almanac and get the rows as stored; blank values are null. Give the ' +
        'person the actual values and do not average or rank unless they ask. The prices view is large: filter it ' +
        'by commodity, place or price_type. Names are spelled as each source spells them, so look them up with ' +
        'SELECT DISTINCT when unsure. If cut_off is true there are more rows: say so or narrow the query. ' +
        'Mention the dataset\'s cautions where they matter.',
      inputSchema: {
        sql: z.string().describe('A single SELECT statement (SQLite)'),
        max_rows: z.number().int().min(1).max(1000).optional().describe('Most rows to return, default 200'),
      },
    },
    async ({ sql, max_rows }) => {
      console.log('query_almanac called with:', JSON.stringify({ sql, max_rows }));
      return answer({ action: 'query', sql, max_rows });
    }
  );
}
