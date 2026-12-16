import { defineKnowledgeEntries } from './shared.js';

const SMALL_ENTERPRISE_ACCOUNTING_SOURCE = {
  source: '小企业会计准则及附录',
  sourceTitle: '小企业会计准则——会计科目、主要账务处理和财务报表',
  sourceType: 'official_accounting_standard',
  sourceUri: 'https://kjs.mof.gov.cn/zhengcefabu/201111/P020111118325852734144.pdf',
  sourceLocator: '财政部财会〔2011〕17号附录，会计科目、主要账务处理和财务报表；仅适用于确认执行小企业会计准则的企业',
  effectiveFrom: '2013-01-01T00:00:00.000Z'
};

const ENTERPRISE_ACCOUNTING_BASIC_SOURCE = {
  source: '企业会计准则——基本准则',
  sourceTitle: '企业会计准则——基本准则（2014年修改）',
  sourceType: 'official_accounting_standard',
  sourceUri: 'https://www.mof.gov.cn/zcsjtsgb/gztsgb/201407/t20140723_3578373.htm',
  sourceLocator: '财政部令第76号重新公布的《企业会计准则——基本准则》第二条至第十九条及第二十条至第四十三条',
  effectiveFrom: '2014-07-23T00:00:00.000Z'
};

const ENTERPRISE_ACCOUNTING_POLICY_SOURCE = {
  source: '企业会计准则第28号——会计政策、会计估计变更和差错更正',
  sourceTitle: '企业会计准则第28号——会计政策、会计估计变更和差错更正',
  sourceType: 'official_accounting_standard',
  sourceUri: 'https://kjs.mof.gov.cn/zt/kjzzss/kuaijizhunzeshishi/200806/t20080618_46220.htm',
  sourceLocator: '《企业会计准则第28号——会计政策、会计估计变更和差错更正》第三条至第七条及第十五条，会计政策一致性、变更条件、追溯调整、未来适用和披露',
  effectiveFrom: '2007-01-01T00:00:00.000Z'
};

const ENTERPRISE_STATEMENT_PRESENTATION_SOURCE = {
  source: '企业会计准则第30号——财务报表列报',
  sourceTitle: '企业会计准则第30号——财务报表列报（财会〔2014〕7号，2014年修订）',
  sourceType: 'official_accounting_standard',
  sourceUri: 'https://kjs.mof.gov.cn/zt/kjzzss/kuaijizhunzeshishi/200806/t20080618_46218.htm',
  sourceLocator: '财会〔2014〕7号修订的《企业会计准则第30号——财务报表列报》第一条至第十二条，报表组成、持续经营、权责发生制、一致性、重要性、不得抵销和比较信息',
  effectiveFrom: '2014-07-01T00:00:00.000Z'
};

const HUMAN_ACCOUNTABILITY_SOURCE = {
  source: '帐灵财税人工责任边界',
  sourceTitle: '帐灵财税人工责任边界 V2',
  sourceType: 'platform_safety_policy',
  sourceUri: 'platform://policy/human-accountability-v2',
  sourceLocator: 'AI草稿、人工确认、独立复核、Accounting Service 正式写入、历史更正、版本保留和审计留痕控制',
  effectiveFrom: '2026-07-30T00:00:00.000Z'
};

export const ACCOUNTING_RECORDS_KNOWLEDGE_V1 = defineKnowledgeEntries({
  domain: 'accounting_records',
  category: '会计核算',
  defaultSource: {
    source: '中华人民共和国会计法',
    sourceTitle: '中华人民共和国会计法（2024年修正）',
    sourceType: 'official_law',
    sourceUri: 'https://kjs.mof.gov.cn/zt/kjfxcgc/kjfqw/202408/t20240814_3941788.htm',
    sourceLocator: '第二章会计核算、第三章公司企业会计核算的特别规定及第五章会计机构和会计人员',
    effectiveFrom: '2024-07-01T00:00:00.000Z'
  },
  defaultCapabilities: ['bookkeeping_preparation', 'review_center', 'risk_monitoring'],
  defaultTaxTypes: ['会计核算'],
  defaultResponsibleRole: '记账会计',
  defaultHandoffRole: '审核会计／质控',
  entries: [
    {
      topicCode: 'source_document_review',
      title: '原始凭证接收与真实性完整性核对',
      summary: '委托人对所提供资料承担约定责任，代理记账机构仍须履行审核监督职责，不能把文件上传等同于资料有效。',
      scope: '适用于票据、合同、付款记录、出入库记录、费用报销单及其他原始业务资料进入做账准备阶段。',
      guidance: '委托人应按合同对资料的真实、完整和合法承担责任，代理记账机构按所属期间和业务事项履行审核监督，核对交易主体、日期、项目、金额、数量、资金流和审批链。对不真实、不合法的原始凭证不予受理并按制度报告；对记载不准确、不完整的退回补正。复印件、截图或电子文件须说明来源并保持可读，AI只可提取字段、识别重复和列出差异，不能替任何一方证明交易真实。',
      requiredMaterials: ['原始凭证或电子原件', '合同订单或业务说明', '付款收款或资金流水', '必要的审批及验收记录'],
      allowedOutputs: ['资料分类清单', '退回补正清单', '拒绝受理或升级事项', '原始凭证字段提取结果'],
      prohibitedActions: ['替委托人证明资料真实合法', '不真实不合法仍予受理', '缺少依据时补造业务事实'],
      keywords: ['原始凭证', '真实性核对', '资料完整性', '业务依据'],
      humanConfirmationScenarios: ['原始凭证要素冲突或疑似涂改', '交易背景与资金流无法相互印证', '仅有复印件截图且来源无法确认'],
      questionPatterns: ['这张票能不能直接入账', '客户只给截图可以做账吗'],
      source: '代理记账基础工作规范（试行）',
      sourceTitle: '代理记账基础工作规范（试行）',
      sourceType: 'official_accounting_standard',
      sourceUri: 'https://kjs.mof.gov.cn/zhengcefabu/202311/t20231124_3918214.htm',
      sourceLocator: '财会〔2023〕27号，委托人资料责任、代理记账机构审核监督及原始凭证处理要求',
      effectiveFrom: '2024-01-01T00:00:00.000Z'
    },
    {
      topicCode: 'voucher_draft_review',
      sourceDetails: HUMAN_ACCOUNTABILITY_SOURCE,
      title: '记账凭证草稿编制与独立审核',
      summary: '凭证草稿需要同时说明业务依据、科目、金额和期间，并在人工审核通过后才可进入正式账务写入。',
      scope: '适用于依据已核实原始资料生成记账凭证建议、修改草稿以及提交审核的过程。',
      guidance: '一项经济业务应建立可追溯的原始资料关联，明确摘要、会计期间、借贷科目、金额、币种、辅助核算和制单依据。AI只可提出科目和摘要建议或生成待审核草稿；经办会计应核对业务实质、期间归属和借贷平衡，独立审核人复核后，才可授权 Accounting Service 写入正式账务。退回、修改和再次审核均须保留版本与原因，不得覆盖历史。',
      requiredMaterials: ['已核实原始凭证', '业务事项说明', '适用会计政策', '辅助核算对象资料'],
      allowedOutputs: ['记账凭证草稿', '科目建议', '摘要建议', '审核检查清单'],
      prohibitedActions: ['AI直接写入正式账簿', '执行人审核自己的正式结果', '覆盖已审核历史版本'],
      keywords: ['记账凭证', '凭证草稿', '借贷平衡', '独立审核'],
      humanConfirmationScenarios: ['科目或期间存在多种合理处理', '涉及重大估计或以前期间调整', '准备正式入账'],
      questionPatterns: ['帮我生成这笔业务的凭证', '这个凭证可以审核通过吗'],
      changeSummary: '凭证草稿、独立复核和 Accounting Service 写入属于帐灵平台内部控制，改用人工责任政策而非会计法作为直接流程依据。'
    },
    {
      topicCode: 'enterprise_standard_framework_policy_consistency',
      sourceDetails: ENTERPRISE_ACCOUNTING_POLICY_SOURCE,
      accountingFrameworks: ['企业会计准则'],
      title: '企业会计准则会计政策与口径一致性核对',
      summary: '已确认执行企业会计准则的账套，应核对具体准则、既有会计政策和比较期间口径；会计政策变更须由专业人员判断并留痕。',
      scope: '仅适用于已由责任人员确认执行《企业会计准则》的企业进行会计政策、科目口径、比较信息和政策变更准备。',
      guidance: '核对适用的具体企业会计准则、历史会计政策、科目与报表映射及比较期间口径。相同或相似交易应保持会计政策一致；确需变更时，应由专业人员判断准则依据、生效期间、追溯或未来适用方式及披露影响。AI可以整理政策差异、列出待核具体准则和生成变更影响清单，不得自行确定或变更正式会计政策。会计框架是否适用由“会计框架确认”知识和有权限的责任人员另行判断。',
      requiredMaterials: ['已确认的企业会计准则适用记录', '当前会计政策和科目表', '历史同类交易处理及比较报表', '拟适用具体准则和政策变更审批'],
      allowedOutputs: ['会计政策与科目口径核对表', '待核具体准则清单', '历史可比性差异提示', '政策变更影响草稿'],
      prohibitedActions: ['混用未经确认的会计政策或科目口径', 'AI自行确定会计政策', '无审批改写历史会计口径'],
      keywords: ['企业会计准则', '会计政策', '科目口径', '可比性'],
      humanConfirmationScenarios: ['适用具体准则或会计政策不明确', '拟变更重要会计政策', '历史口径与当前报表无法保持可比'],
      questionPatterns: ['企业会计准则账套怎样核对会计政策和科目口径', '企业会计准则下变更会计政策前需要核对什么']
    },
    {
      topicCode: 'enterprise_standard_period_recognition_review',
      sourceDetails: {
        ...ENTERPRISE_ACCOUNTING_BASIC_SOURCE,
        sourceLocator: '财政部令第76号重新公布的《企业会计准则——基本准则》第五条至第十九条，主体、持续经营、会计期间、权责发生制、真实性、可比性、实质重于形式、谨慎性和及时性'
      },
      accountingFrameworks: ['企业会计准则'],
      title: '企业会计准则期间归属与确认基础核对',
      summary: '企业会计准则下的确认和期间归属应以实际交易、权责发生制和经济实质为基础，不能只按发票或收付款日期入账。',
      scope: '仅适用于执行《企业会计准则》的企业处理跨期收入费用、期末截止、预收预付、暂估和会计估计前的基础核对。',
      guidance: '建立合同、履约、交付验收、结算、收付款、发票和会计记录的证据时间线，先确认实际交易及经济实质，再识别应适用的具体企业会计准则和所属期间。系统可提示跨期差异、缺失证据和待核具体准则；不能仅依据开票或付款日期确认收入费用，也不能在未核对具体准则时自动生成重大暂估、减值或历史调整。',
      requiredMaterials: ['合同及履约交付证据', '结算发票和收付款资料', '适用具体企业会计准则', '历史会计政策及期后事项'],
      allowedOutputs: ['交易证据时间线', '期间归属候选及差异', '待核具体准则清单', '人工判断和调整草稿'],
      prohibitedActions: ['仅按发票日期确认期间', '未核具体准则自动作出重大估计', '自动调整正式历史账务'],
      keywords: ['企业会计准则', '权责发生制', '期间归属', '经济实质'],
      humanConfirmationScenarios: ['履约时点或经济实质存在争议', '涉及重大暂估估计或跨期调整', '具体企业会计准则适用不明确'],
      questionPatterns: ['企业会计准则下跨期收入费用先核对什么', '执行企业会计准则时能不能只按发票日期入账']
    },
    {
      topicCode: 'enterprise_standard_assets_liabilities_review',
      sourceDetails: {
        ...ENTERPRISE_ACCOUNTING_BASIC_SOURCE,
        sourceLocator: '财政部令第76号重新公布的《企业会计准则——基本准则》第二十条至第四十三条，资产、负债、所有者权益、收入、费用、利润和会计计量'
      },
      accountingFrameworks: ['企业会计准则'],
      riskLevel: 'high',
      title: '企业会计准则资产负债确认与计量前置核对',
      summary: '资产、负债及相关损益的确认计量必须先核对经济利益、权利义务和具体准则，AI不得代替会计作重大估计。',
      scope: '仅适用于执行《企业会计准则》的企业进行资产负债分类、初始及后续计量、减值、公允价值和处置准备。',
      guidance: '按交易或事项核对企业是否拥有或控制资源、是否承担现时义务、经济利益流入流出的可能性及金额能否可靠计量，并进一步识别存货、固定资产、无形资产、金融工具、职工薪酬等适用的具体准则。系统只能整理证据、提示分类和计量候选、列出具体准则缺口；不能用发票名称直接确定资产类别，也不能自动选择公允价值、确认减值、预计负债或处置损益。',
      requiredMaterials: ['权利义务和交易合同', '取得使用处置及盘点资料', '适用具体企业会计准则', '估值减值和管理层审批依据'],
      allowedOutputs: ['资产负债确认条件核对表', '计量基础候选与差异', '待核具体准则和估计事项', '独立审核待办'],
      prohibitedActions: ['AI确定重大会计估计', '无具体准则依据选择计量基础', '直接写入资产负债或处置结果'],
      keywords: ['企业会计准则', '资产负债', '会计计量', '重大估计'],
      humanConfirmationScenarios: ['分类或具体准则适用存在争议', '涉及减值公允价值或预计负债', '金额重大或证据不能可靠支持计量'],
      questionPatterns: ['企业会计准则下资产负债确认和计量需要核对什么', '执行企业会计准则时能否让AI直接确定减值或公允价值']
    },
    {
      topicCode: 'enterprise_standard_close_reporting',
      sourceDetails: ENTERPRISE_STATEMENT_PRESENTATION_SOURCE,
      accountingFrameworks: ['企业会计准则'],
      riskLevel: 'high',
      title: '企业会计准则月结与财务报表列报核对',
      summary: '企业会计准则报表必须基于已审核确认计量结果编制，附注不能替代错误确认计量，列报应保持完整和可比。',
      scope: '仅适用于执行《企业会计准则》的企业进行月结年结、个别或合并报表范围识别、报表列报及附注准备。',
      guidance: '结账前确认凭证审核、账证账账账实核对、持续经营评估、重大异常和期后事项处理状态，再识别个别或合并报表、年度或中期报告以及现金流量表等具体准则要求。财务报表应基于实际交易的已审核确认计量结果，完整包含适用组成部分，保持列报一致、重要项目单列、不得不当抵销并提供比较信息。AI可生成检查清单和报表预览，不能用附注弥补不恰当确认计量，也不能正式结账或确认报表。',
      requiredMaterials: ['已审核账务版本和结账检查记录', '持续经营及重大事项资料', '报表范围和适用具体准则', '比较数据、附注及复核记录'],
      allowedOutputs: ['企业会计准则结账检查清单', '报表组成和列报差异', '比较信息及附注待办', '待审核报表预览'],
      prohibitedActions: ['用附注替代错误确认计量', '不当抵销报表项目', 'AI自动正式结账或确认报表'],
      keywords: ['企业会计准则', '财务报表列报', '持续经营', '比较信息'],
      humanConfirmationScenarios: ['持续经营存在重大不确定性', '个别合并或中期报表范围不清', '执行正式结账或对外确认报表'],
      questionPatterns: ['企业会计准则月结和财务报表列报要检查什么', '企业会计准则报表可以用附注代替错误确认计量吗']
    },
    {
      topicCode: 'chart_of_accounts_auxiliary',
      sourceDetails: SMALL_ENTERPRISE_ACCOUNTING_SOURCE,
      accountingFrameworks: ['小企业会计准则'],
      title: '会计科目与辅助核算使用规则',
      summary: '科目和辅助核算应保持机构账套口径一致，新增或变更映射必须评估对历史可比性和报表的影响。',
      scope: '适用于科目选择、明细科目建立、客户供应商及部门项目等辅助核算映射。',
      guidance: '先识别企业适用的会计制度、既有科目表和报表映射，再根据业务实质选择科目及辅助核算。相同业务应维持一致口径；确需新增、停用或重分类时，应记录生效期间、原因、影响范围和历史数据处理方式。AI可以推荐候选科目并提示与历史口径差异，不得自行创建正式科目、批量重分类或改变报表映射。',
      requiredMaterials: ['适用会计制度', '当前科目表', '历史同类业务凭证', '报表及辅助核算映射'],
      allowedOutputs: ['候选科目建议', '历史口径对比', '辅助核算缺失提示', '变更影响清单'],
      prohibitedActions: ['自行新增正式科目', '无审批批量重分类', '改变正式报表映射'],
      keywords: ['会计科目', '辅助核算', '科目映射', '口径一致'],
      humanConfirmationScenarios: ['新增一级或重要明细科目', '科目变更影响历史可比性', '需要批量重分类已有凭证'],
      questionPatterns: ['这笔费用应该放哪个科目', '可以给客户新增一个明细科目吗']
    },
    {
      topicCode: 'bank_cash_reconciliation',
      sourceDetails: SMALL_ENTERPRISE_ACCOUNTING_SOURCE,
      accountingFrameworks: ['小企业会计准则'],
      title: '银行存款与现金核对',
      summary: '银行和现金账必须与可核验流水及盘点结果勾稽，未达事项和不明收支需要逐笔查明并留痕。',
      scope: '适用于银行流水导入、账面余额核对、现金盘点以及不明收支和未达账项处理。',
      guidance: '按账户、币种和所属期完整获取银行流水，将期初余额、本期收支、期末余额与账面记录逐笔勾稽。对未达账项、不明收付款、个人账户代收代付、现金负数或长期挂账，应形成差异清单并向客户或责任人取证。AI可以匹配流水和凭证、识别重复或缺失，但不得猜测交易对手或用途，也不得以调平余额为目的生成无依据凭证。',
      requiredMaterials: ['完整银行流水或银行对账单', '现金盘点记录', '账面银行现金明细', '未达事项证明和业务说明'],
      allowedOutputs: ['流水匹配建议', '余额差异表', '未达账项清单', '不明收支待确认清单'],
      prohibitedActions: ['猜测不明款项用途', '为调平余额虚构凭证', '未经确认核销长期挂账'],
      keywords: ['银行对账', '现金盘点', '未达账项', '不明收支'],
      humanConfirmationScenarios: ['个人账户参与企业收支', '流水用途长期无法确认', '账面余额与银行或盘点差异重大'],
      questionPatterns: ['银行流水和账上对不上怎么办', '这笔不明收款怎么记账']
    },
    {
      topicCode: 'revenue_expense_cutoff',
      sourceDetails: SMALL_ENTERPRISE_ACCOUNTING_SOURCE,
      accountingFrameworks: ['小企业会计准则'],
      title: '收入成本费用与会计期间截止',
      summary: '收入和成本费用应按真实履约及受益期间确认，不能只按开票或收付款日期机械归入当期。',
      scope: '适用于月末跨期业务、已收未开、已开未履约、预付待摊、暂估成本和期后单据。',
      guidance: '先核对合同约定、履约或验收证据、货物交付、服务期间、发票和资金流，判断经济业务是否已经发生以及应归属的会计期间。对跨期收入费用、暂估、预收预付和期后收到票据，应建立后续冲回或结转跟踪。AI可识别日期差异和提出截止性检查清单，但不得仅凭发票日期确认收入成本，也不得自动作出重大暂估和跨期调整。',
      requiredMaterials: ['合同及履约条款', '交付验收记录', '发票与资金流水', '期后事项及暂估明细'],
      allowedOutputs: ['截止性差异提示', '跨期事项清单', '暂估和冲回待办', '期间归属建议'],
      prohibitedActions: ['仅按开票日期确认收入', '无依据确认暂估金额', '自动调整以前期间正式账务'],
      keywords: ['收入确认', '成本费用', '截止性', '跨期事项'],
      humanConfirmationScenarios: ['履约时点或受益期间不明确', '暂估金额重大或缺乏依据', '涉及以前期间差错更正'],
      questionPatterns: ['月底开的票是不是都算本月收入', '上月费用票这个月才到怎么处理']
    },
    {
      topicCode: 'payroll_tax_accrual',
      sourceDetails: SMALL_ENTERPRISE_ACCOUNTING_SOURCE,
      accountingFrameworks: ['小企业会计准则'],
      title: '工资薪酬与相关负债计提核对',
      summary: '工资计提应以批准的人员薪酬资料为基础，并与发放、个税及社保等记录保持人员和期间一致。',
      scope: '适用于工资、奖金、津贴、代扣款项及相关负债的月度会计处理准备。',
      guidance: '核对在职离职名单、薪酬审批、考勤或绩效依据、应发实发、代扣项目和发放流水，确保人员身份和所属期一致。工资会计记录应与个税申报及社保公积金资料建立勾稽关系，对差异形成说明。AI可以整理薪资表、发现重复人员或金额差异，但不得决定薪酬标准、补造审批或自行确认个税和社保处理。',
      requiredMaterials: ['人员花名册和变动记录', '经批准的工资表', '发放银行流水', '个税及社保公积金相关记录'],
      allowedOutputs: ['薪酬勾稽表', '人员与金额差异清单', '工资凭证草稿', '待补审批提示'],
      prohibitedActions: ['决定或修改薪酬标准', '补造工资审批', '自行确认税费申报结果'],
      keywords: ['工资计提', '薪酬核对', '个税勾稽', '社保公积金'],
      humanConfirmationScenarios: ['工资表未经授权人批准', '实发金额与工资表差异', '人员身份或所属期间存在争议'],
      questionPatterns: ['工资凭证需要哪些资料', '工资表和银行实发不一致怎么办']
    },
    {
      topicCode: 'fixed_assets_inventory',
      sourceDetails: SMALL_ENTERPRISE_ACCOUNTING_SOURCE,
      accountingFrameworks: ['小企业会计准则'],
      title: '固定资产与存货核算基础',
      summary: '资产和存货核算必须核对取得、使用、盘点及处置证据，分类和计量不能只依赖发票名称。',
      scope: '适用于固定资产确认、折旧准备、存货入库出库、盘点差异和资产处置的资料整理。',
      guidance: '结合金额、用途、预计使用情况和企业适用会计政策判断资产分类，建立资产卡片或存货明细并关联采购、验收、领用和付款资料。定期核对实物盘点，差异应查明原因并经过审批；报废、出售、盘亏或减值等事项需取得处置和责任认定证据。AI可提取资产信息、计算待审核折旧建议和提示盘点差异，不得自行确认资产类别、使用年限、减值或处置损益。',
      requiredMaterials: ['采购合同和发票', '验收入库或资产启用记录', '资产卡片或存货明细', '盘点和处置审批资料'],
      allowedOutputs: ['资产分类候选', '折旧计算草稿', '盘点差异清单', '处置资料缺失提示'],
      prohibitedActions: ['自行确定重大会计估计', '无审批核销盘亏', '直接写入资产处置结果'],
      keywords: ['固定资产', '存货盘点', '折旧', '资产处置'],
      humanConfirmationScenarios: ['资产分类或使用年限需要专业判断', '盘点差异重大或原因不明', '涉及减值报废和处置损益'],
      questionPatterns: ['买的设备应该进费用还是固定资产', '库存盘亏可以直接做掉吗']
    },
    {
      topicCode: 'related_party_owner_transactions',
      sourceDetails: SMALL_ENTERPRISE_ACCOUNTING_SOURCE,
      accountingFrameworks: ['小企业会计准则'],
      riskLevel: 'high',
      title: '股东及关联方往来核对',
      summary: '股东和关联方资金往来需区分真实业务、借款、出资及分配等性质，长期挂账必须持续跟踪。',
      scope: '适用于股东个人账户收支、关联企业往来、备用金、其他应收应付及投资分配相关事项。',
      guidance: '逐笔核对资金来源去向、合同或决议、用途、偿还安排和实际业务，区分企业经营收支、借款、出资、分红或代垫款。不得仅因交易对象是股东或关联方就统一挂往来科目。长期大额挂账、频繁个人卡收付或资金性质无法确认时，应升级风险并要求管理层书面说明，必要时由专业人员评估税务和法律影响。',
      requiredMaterials: ['关联关系和人员身份资料', '资金流水', '合同借据或股东决议', '用途与偿还记录'],
      allowedOutputs: ['关联方往来明细', '长期挂账提示', '资金性质待确认清单', '风险升级建议'],
      prohibitedActions: ['推定为借款或分红', '自动核销长期挂账', '替管理层作重大性质判断'],
      keywords: ['股东往来', '关联方', '个人卡收付', '长期挂账'],
      humanConfirmationScenarios: ['大额或长期股东往来', '个人账户频繁代收代付', '资金性质可能涉及出资或利润分配'],
      questionPatterns: ['老板从公司拿的钱怎么记', '关联公司往来长期挂账有问题吗']
    },
    {
      topicCode: 'period_close_statements',
      sourceDetails: SMALL_ENTERPRISE_ACCOUNTING_SOURCE,
      accountingFrameworks: ['小企业会计准则'],
      riskLevel: 'high',
      title: '月结检查与财务报表形成',
      summary: '月结前应完成账证账账和账实核对、异常清理及审核，报表只能基于已确认的账务版本生成。',
      scope: '适用于月度结账准备、余额复核、试算平衡、报表生成及结账后的状态管理。',
      guidance: '结账前检查资料完整性、凭证审核状态、银行现金勾稽、往来余额、税费计提、资产存货及异常事项，确认本期未完成事项已有记录和责任人。财务报表应从同一已审核账务版本生成，并核对期初期末和表间勾稽。AI可执行检查、列出异常和生成待复核报表预览；正式结账和报表确认须由有权限会计操作，不能以试算平衡替代业务真实性审核。',
      requiredMaterials: ['本期已审核凭证', '科目余额和明细账', '对账及盘点结果', '月结检查与异常处理记录'],
      allowedOutputs: ['月结检查清单', '余额异常提示', '报表预览', '未完成事项列表'],
      prohibitedActions: ['AI自动正式结账', '以借贷平衡替代业务审核', '用未审核凭证形成正式报表'],
      keywords: ['月度结账', '试算平衡', '财务报表', '表间勾稽'],
      humanConfirmationScenarios: ['存在未审核凭证或未解决差异', '报表勾稽异常', '执行正式结账或确认报表'],
      questionPatterns: ['这个月可以结账了吗', '报表平了是不是就没问题']
    },
    {
      topicCode: 'financial_report_responsibility_signoff',
      responsibleRole: '项目负责人／主办会计',
      handoffRole: '财税主管／机构负责人',
      riskLevel: 'high',
      title: '正式财务报告签名盖章与对外提供',
      summary: '代理记账机构为委托人编制的财务会计报告，应由法定责任主体签名并盖章后再依法对外提供。',
      scope: '适用于代理记账机构为委托人编制财务会计报告后的责任主体确认、签名盖章和对外提供。',
      guidance: '代理记账机构为委托人编制的财务会计报告，应当经代理记账机构负责人和委托人负责人签名并盖章后，再按照有关法律、法规和国家统一的会计制度对外提供。签名盖章必须由真实责任主体完成；AI只能整理待签材料、检查责任主体是否齐全和生成待办，不能代替任何负责人签名盖章或把未完成签章的报告标记为可对外提供。',
      requiredMaterials: [
        '拟对外提供的财务会计报告',
        '代理记账机构负责人身份和签名盖章',
        '委托人负责人身份和签名盖章',
        '适用法律法规及委托合同约定'
      ],
      allowedOutputs: ['双方负责人签章待办', '责任主体缺失清单', '对外提供条件核对结果'],
      prohibitedActions: ['AI代替责任人签名盖章', '缺少任一法定责任主体签章即对外提供', '把内部预览标记为正式对外报告'],
      keywords: ['财务报告', '签名盖章', '机构负责人', '委托人负责人'],
      humanConfirmationScenarios: ['代理记账机构负责人签名盖章', '委托人负责人签名盖章', '正式财务会计报告准备对外提供'],
      questionPatterns: ['代理记账财务报告对外提供前需要谁签名盖章', '财务会计报告没有双方负责人盖章可以对外提供吗'],
      source: '代理记账管理办法',
      sourceTitle: '代理记账管理办法',
      sourceType: 'official_regulation',
      sourceUri: 'https://www.mof.gov.cn/gp/xxgkml/tfs/201903/t20190318_3195239.htm',
      sourceLocator: '财政部令第98号重新公布的《代理记账管理办法》第十五条，双方负责人签名并盖章后方可依法对外提供',
      effectiveFrom: '2019-03-14T00:00:00.000Z',
      changeSummary: '签名盖章主张改用《代理记账管理办法》第十五条作为直接依据；平台版本和复核控制拆分为独立内部控制主题。'
    },
    {
      topicCode: 'financial_report_platform_review_control',
      sourceDetails: HUMAN_ACCOUNTABILITY_SOURCE,
      responsibleRole: '项目负责人／主办会计',
      handoffRole: '财税主管／机构负责人',
      riskLevel: 'high',
      title: '财务报告版本、复核与交付留痕控制',
      summary: '帐灵内部生成和交付财务报告时，应锁定同一正式账务版本，完成人工复核并保留修订和交付记录。',
      scope: '适用于财务报告预览、内部复核、版本冻结、交付留痕以及已交付报告的更正。',
      guidance: '先锁定企业、会计期间、适用会计准则、报告范围和 Accounting Service 正式账务批次，从同一已审核账务版本生成报告。编制人完成账表勾稽和差异说明，独立审核人复核关键判断；重大事项由主管复核。报告须记录版本、审批、交付对象、送达和签收，发现错误时生成新版本并保留原报告、修订原因和前后差异。以上是帐灵平台内部控制，不替代适用法律、会计制度和法定签章要求。',
      requiredMaterials: ['适用会计准则和报告范围', 'Accounting Service 正式账务批次', '内部复核和重大事项说明', '报告版本、交付和签收记录'],
      allowedOutputs: ['报告预览', '账表勾稽及差异清单', '独立复核待办', '交付和修订时间线'],
      prohibitedActions: ['用未审核或不同账务版本拼接报告', 'AI代替人员完成复核', '覆盖原报告或删除修订历史'],
      keywords: ['财务报告版本', '独立复核', 'Accounting Service', '交付留痕'],
      humanConfirmationScenarios: ['存在未结重大差异或重大会计估计', '准备冻结并交付报告版本', '更正已经交付的财务报告'],
      questionPatterns: ['财务报告在帐灵中怎样完成版本和复核控制', '财务报告发现错误可以直接覆盖原版本吗'],
      changeSummary: '新增平台内部财务报告版本和复核主题，与法定签名盖章要求分开治理。'
    },
    {
      topicCode: 'error_correction_reopening',
      sourceDetails: HUMAN_ACCOUNTABILITY_SOURCE,
      riskLevel: 'high',
      title: '会计差错更正与已结期间重开',
      summary: '已入账或已结期间发现差错时，应评估影响并按审批后的更正方案处理，历史记录不得被无痕覆盖。',
      scope: '适用于凭证差错、跨期错误、已结账期间调整、报表重述及其关联申报影响分析。',
      guidance: '先记录发现时间、原始处理、差错原因、影响期间和涉及报表税务事项，由经办会计提出更正方案并由独立审核人确认。需要重开期间、红冲或补充凭证时，应经过授权并保留前后版本、审批、执行人与结果。AI可定位影响范围和生成更正草稿，不得删除原凭证、无审批改写历史，也不得自行决定是否需要更正申报。',
      requiredMaterials: ['原凭证及原始资料', '差错说明和影响分析', '更正方案', '审批和必要的税务处理意见'],
      allowedOutputs: ['差错影响清单', '更正凭证草稿', '重开期间申请材料', '前后差异对比'],
      prohibitedActions: ['删除或覆盖原始历史', '自动重开已结期间', '自行提交更正申报'],
      keywords: ['会计差错', '更正凭证', '期间重开', '历史版本'],
      humanConfirmationScenarios: ['影响以前年度或已对外报表', '需要重开已结期间', '可能触发更正申报或重大责任'],
      questionPatterns: ['上个月凭证做错了怎么改', '可以直接删除已经记账的凭证吗'],
      changeSummary: '差错更正、重开授权和历史版本保留属于帐灵平台内部控制，改用人工责任政策作为直接流程依据。'
    }
  ]
});
