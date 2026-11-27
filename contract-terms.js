/**
 * Contract terms template — single source of truth for the designer royalty
 * agreement.
 *
 * The shape of CURRENT_TEMPLATE is what gets snapshotted into a contract row's
 * terms_json field at signing time, so contracts are immutable once signed:
 * editing this file does not retroactively change anyone's existing deal,
 * only what the next person sees on the signing screen.
 *
 * Bump TEMPLATE_VERSION whenever the meaning or structure of the terms
 * changes (not just typo fixes). The version travels with the snapshot so a
 * future migration can tell old shapes from new ones.
 *
 * The schedule is walked by royalties.js. Each tier carries either a
 * duration_months or null (perpetual). The royalty calc finds the earliest
 * tier whose cumulative duration boundary the elapsed time has not yet
 * crossed; the perpetual tier (duration_months = null) catches everything
 * after the final bounded tier expires.
 *
 * The sections array is ordered — both the modal renderer and the PDF
 * generator iterate it in order, so the legal flow reads top-to-bottom.
 */

const TEMPLATE_VERSION = 3;

const CURRENT_TEMPLATE = {
  version: TEMPLATE_VERSION,
  title: 'Designer Royalty Agreement',
  parties: {
    company_name: 'Mission Control',
    designer_role: 'Designer',
  },
  schedule: [
    { rate_pct: 10, duration_months: 12 },
    { rate_pct: 5,  duration_months: 16 },
    { rate_pct: 3,  duration_months: null },
  ],
  // term_start: when does the schedule clock start ticking?
  //   - 'first_listed' = the moment the resulting product is listed for sale
  //     online (set on the contract row as `term_start_at` at that point).
  //   - The signed_at date is recorded separately for legal proof.
  term_start: 'first_listed',
  royalty_base: 'product_subtotal',
  payout_cadence: 'monthly',
  refunds_clawback: true,
  sections: [
    {
      heading: 'Royalty Schedule',
      body: [
        'In exchange for the rights granted under this Agreement, the Company will pay the Designer a royalty calculated as a percentage of the product subtotal at the time of each sale (the "Royalty Base"). The Royalty Base excludes taxes, shipping, platform fees, and any other deductions.',
        'The royalty percentage steps down on the schedule below. The clock starts on the date the resulting product is first listed for sale online (the "Listing Date"):',
        '  • Months 1–12 from the Listing Date: 10%',
        '  • Months 13–28 from the Listing Date: 5%',
        '  • Month 29 onward (perpetual): 3%',
        'Refunds and cancellations reduce royalties: any sale that is later refunded or cancelled is excluded from the Royalty Base. Royalties are only paid on sales that are fully completed and kept by the buyer.',
      ],
    },
    {
      heading: 'Payouts',
      body: [
        'Royalties are paid no less frequently than once per calendar month. The Company and the Designer may mutually agree to a different cadence in writing.',
      ],
    },
    {
      heading: 'Intellectual Property',
      body: [
        'From the moment the Designer delivers the 3D model files to the Company, the Designer grants the Company exclusive rights to the design blueprint — meaning the specific 3D model files, derivative files, and prints produced from them. The Company does not acquire rights to the underlying intellectual property, concept, character, or subject matter on which the design is based.',
        'The Designer may not resell, redistribute, share, or otherwise make available the design files, derivative files, prints derived from them, or any portion thereof to any third party without the express written consent of the Company.',
      ],
    },
    {
      heading: 'File Custody and Edits',
      body: [
        'Although the Company holds exclusive rights to the design blueprint, the Designer is responsible for storing the working source files for the design.',
        'If small edits are required in the future — such as minor dimensional adjustments — the designer may be asked to complete those edits.',
        'This responsibility does not extend to substantial new features or work materially beyond the scope of the original design.',
      ],
    },
    {
      heading: 'Company Conduct',
      body: [
        'The Company has discretion over how, where, and when to sell the product, and is under no obligation to list it on any particular platform or to keep it listed indefinitely. The Company may pause or discontinue sales without that constituting a breach of this Agreement.',
      ],
    },
    {
      heading: 'Breach by the Designer',
      body: [
        'Each of the following constitutes a material breach by the Designer, which entitles the Company to terminate this Agreement immediately, cease all further royalty payments, and retain its exclusive rights to the design blueprint:',
        '  (a) sharing, reselling, or otherwise distributing the design files or derivative prints to any unauthorized party; or',
        '  (b) producing or selling a competing or derivative product based on the design.',
      ],
    },
    {
      heading: 'Buyout (Optional)',
      body: [
        'Either party may at any time propose a buyout of the other party\'s rights or royalty interest under this Agreement. The Designer may propose to sell their future royalty interest to the Company in exchange for a lump-sum payment; the Company may propose to acquire the Designer\'s royalty interest based on the trailing annual sales of the product.',
        'A buyout proposal is a request only. The receiving party is under no obligation to accept. If no buyout is agreed, this Agreement continues in full force.',
      ],
    },
    {
      heading: 'Acknowledgment',
      body: [
        'By typing your full legal name and checking the acknowledgment box on the signing screen, you confirm that you have read this Agreement in full, understand its terms, and agree to be bound by them. Your typed name constitutes your electronic signature for the purposes of this Agreement.',
      ],
    },
  ],
};

function getCurrentTemplate() {
  return CURRENT_TEMPLATE;
}

module.exports = {
  TEMPLATE_VERSION,
  CURRENT_TEMPLATE,
  getCurrentTemplate,
};
