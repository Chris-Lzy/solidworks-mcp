const SKETCH_ENTITY_SCHEMA = {
  type: 'object',
  properties: {
    type: { type: 'string', enum: ['center_rectangle', 'corner_rectangle', 'circle', 'line', 'arc', 'polygon'] },
    x1: { type: 'number' },
    y1: { type: 'number' },
    x2: { type: 'number' },
    y2: { type: 'number' },
    cx: { type: 'number' },
    cy: { type: 'number' },
    sx: { type: 'number', description: '圆弧起点 X（mm）' },
    sy: { type: 'number', description: '圆弧起点 Y（mm）' },
    ex: { type: 'number', description: '圆弧终点 X（mm）' },
    ey: { type: 'number', description: '圆弧终点 Y（mm）' },
    direction: { type: 'integer', enum: [1, -1], description: '圆弧方向：1=逆时针，-1=顺时针', default: 1 },
    width: { type: 'number' },
    height: { type: 'number' },
    radius: { type: 'number' },
    diameter: { type: 'number' },
    sides: { type: 'integer' },
    construction: { type: 'boolean' },
    auto_dimension: { type: 'boolean', description: '是否自动添加驱动尺寸与原点约束', default: true },
  },
  required: ['type'],
};

const BODY_COLOR_ITEM_PROPERTIES = {
  body_name: { type: 'string', description: '实体名称（如 旋转3；末尾带 * 或 match_prefix=true 按前缀匹配；留空匹配全部实体）' },
  match_prefix: { type: 'boolean', description: '是否按前缀匹配实体名', default: false },
  rgb: { type: 'array', items: { type: 'number' }, minItems: 3, maxItems: 3, description: 'RGB 三元组，支持 0..1 浮点或 0..255 整数，如 [0.08, 0.48, 0.18] 或 [20, 122, 46]' },
  ambient: { type: 'number', default: 0.5 },
  diffuse: { type: 'number', default: 0.85 },
  specular: { type: 'number', default: 0.45 },
  shininess: { type: 'number', default: 0.4 },
  transparency: { type: 'number', default: 0.0 },
  emission: { type: 'number', default: 0.0 },
  clear: { type: 'boolean', description: '为 true 时清除所匹配实体的外观颜色', default: false },
};

const MATE_ENTITY_SCHEMA = {
  description: '可选：平面/实体名字符串，或对象 {name, type, x, y, z, mark}，或零部件几何面选择器 {component, face_type("cylinder"|"plane"), x, y, z, normal?, axis?}',
  anyOf: [
    { type: 'string' },
    {
      type: 'object',
      properties: {
        name: { type: 'string' },
        type: { type: 'string', description: '如 FACE / PLANE / EDGE / AXIS' },
        component: { type: 'string', description: '装配体零部件实例名（实体面选择器模式）' },
        face_type: { type: 'string', enum: ['cylinder', 'plane'] },
        x: { type: 'number', description: '拾取点 X（mm）' },
        y: { type: 'number', description: '拾取点 Y（mm）' },
        z: { type: 'number', description: '拾取点 Z（mm）' },
        normal: { type: 'array', items: { type: 'number' }, minItems: 3, maxItems: 3 },
        axis: { type: 'array', items: { type: 'number' }, minItems: 3, maxItems: 3 },
        mark: { type: 'integer', default: 1 },
      },
    },
  ],
};

export const SOLIDWORKS_2026_TOOLS = [
  // 1. Status & Connection
  {
    name: 'sw_status',
    description: '获取当前 SOLIDWORKS 2026 运行状态、活动文档、文档类型、修改状态与版本信息（所有操作前建议先调用）。',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'sw_reconnect',
    description: '重新附加到正在运行的 SOLIDWORKS 2026 COM 实例，或在 launch=true 时启动 SOLIDWORKS。',
    inputSchema: {
      type: 'object',
      properties: {
        launch: { type: 'boolean', description: '未运行时是否自动启动 SOLIDWORKS', default: false },
        visible: { type: 'boolean', description: '启动时是否显示窗口', default: true },
      },
    },
  },
  {
    name: 'sw_version_info',
    description: '读取 SOLIDWORKS 修订版本号、可执行路径、默认模板路径与窗口可见性。',
    inputSchema: { type: 'object', properties: {} },
  },

  // 2. Documents & Configurations
  {
    name: 'sw_document_new',
    description: '新建 SOLIDWORKS 零件（part）、装配体（assembly）或工程图（drawing），自动使用本机默认模板。',
    inputSchema: {
      type: 'object',
      properties: {
        doc_type: { type: 'string', enum: ['part', 'assembly', 'drawing'], default: 'part' },
        template_path: { type: 'string', description: '可选自定义模板完整路径，留空使用默认模板' },
      },
      required: ['doc_type'],
    },
  },
  {
    name: 'sw_document_open',
    description: '打开指定的 .SLDPRT / .SLDASM / .SLDDRW 文档，支持只读模式与静默模式。',
    inputSchema: {
      type: 'object',
      properties: {
        file_path: { type: 'string', description: '文档完整路径' },
        read_only: { type: 'boolean', default: false },
        silent: { type: 'boolean', default: true },
        visible: { type: 'boolean', default: true, description: '是否在GUI窗口可见打开（false为后台无窗加载，避免MDI窗口溢出）' },
        configuration: { type: 'string', description: '可选指定配置名' },
      },
      required: ['file_path'],
    },
  },
  {
    name: 'sw_document_save',
    description: '保存当前活动文档（已命名文档直接保存）。',
    inputSchema: {
      type: 'object',
      properties: {
        silent: { type: 'boolean', default: true },
      },
    },
  },
  {
    name: 'sw_document_save_as',
    description: '将当前活动文档另存为指定路径（支持 SLDPRT/SLDASM/SLDDRW/STEP/STL/PDF/DXF 等）。',
    inputSchema: {
      type: 'object',
      properties: {
        file_path: { type: 'string', description: '目标完整路径' },
        copy: { type: 'boolean', description: '是否作为副本保存而不切换原文档路径', default: false },
      },
      required: ['file_path'],
    },
  },
  {
    name: 'sw_document_close',
    description: '关闭指定标题的文档（默认仅关闭非用户自开或明确指定的标题，防止误关）。',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', description: '要关闭的文档标题（留空则关闭当前活动文档）' },
      },
    },
  },
  {
    name: 'sw_document_list',
    description: '列出当前 SOLIDWORKS 中所有已打开的文档路径、标题、类型与脏标记。',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'sw_configuration_list',
    description: '列出当前活动文档的所有配置名及当前激活配置。',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'sw_configuration_activate',
    description: '切换到指定配置名称（或创建新配置）。',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: '配置名称' },
        create_if_missing: { type: 'boolean', default: false },
      },
      required: ['name'],
    },
  },

  // 3. Read-only Inspection & Measurement
  {
    name: 'sw_model_tree',
    description: '读取当前活动文档的特征树结构（特征名、类型、压缩状态、错误码）。',
    inputSchema: {
      type: 'object',
      properties: {
        include_suppressed: { type: 'boolean', default: true },
        max_depth: { type: 'integer', default: 3 },
      },
    },
  },
  {
    name: 'sw_model_dimensions',
    description: '读取当前活动文档所有特征的尺寸名称、数值（mm 或度）与所属特征。',
    inputSchema: {
      type: 'object',
      properties: {
        feature_filter: { type: 'string', description: '可选按特征名子串过滤' },
      },
    },
  },
  {
    name: 'sw_model_rebuild_status',
    description: '不触发强制重建，检查模型特征树中的错误/警告（What is Wrong）。',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'sw_model_rebuild',
    description: '执行模型重建（normal 或 force 强制 Ctrl+Q 重建）。',
    inputSchema: {
      type: 'object',
      properties: {
        force: { type: 'boolean', description: 'true 等效于 Ctrl+Q 强制重建', default: false },
      },
    },
  },
  {
    name: 'sw_model_find',
    description: '按名称或类型关键字在特征树中搜索特征。',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '名称或类型关键字' },
      },
      required: ['query'],
    },
  },
  {
    name: 'sw_model_mass',
    description: '读取零件或装配体的质量（kg）、体积（mm3）、表面积（mm2）与重心坐标（mm）。',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'sw_model_bounding_box',
    description: '读取零件或装配体的整体包围盒尺寸（长/宽/高，单位 mm）与最小/最大角点。',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'sw_model_measure',
    description: '测量当前选中两个实体（或按名称选中的面/边/点）之间的距离与角度（mm/度）。',
    inputSchema: {
      type: 'object',
      properties: {
        entity1: { type: 'string', description: '可选实体 1 名称' },
        type1: { type: 'string', description: '实体 1 类型，如 FACE/EDGE/VERTEX/PLANE' },
        entity2: { type: 'string', description: '可选实体 2 名称' },
        type2: { type: 'string', description: '实体 2 类型' },
      },
    },
  },
  {
    name: 'sw_model_materials',
    description: '读取或设置当前零件的材料名称与材料库。',
    inputSchema: {
      type: 'object',
      properties: {
        material_name: { type: 'string', description: '留空仅读取；填写则设置材料，如 6061 Alloy / 304' },
        database: { type: 'string', description: '材料库路径或文件名，默认 solidworks materials.sldmat' },
        configuration: { type: 'string', description: '配置名，留空为当前配置' },
      },
    },
  },
  {
    name: 'sw_body_color',
    description: '读取或批量设置当前零件各独立实体的 RGB 外观颜色与光学属性（IBody2.MaterialPropertyValues2）。不传 items/rgb/clear 时列出所有可见实体名。',
    inputSchema: {
      type: 'object',
      properties: {
        ...BODY_COLOR_ITEM_PROPERTIES,
        items: {
          type: 'array',
          description: '批量上色列表，每项包含 body_name / match_prefix / rgb / ambient / diffuse / specular / shininess / transparency / emission / clear',
          items: {
            type: 'object',
            properties: BODY_COLOR_ITEM_PROPERTIES,
          },
        },
      },
    },
  },

  // 4. Custom Properties & Equations
  {
    name: 'sw_property_list',
    description: '读取当前文档自定义属性或指定配置属性（名称、原始表达式、求值结果）。',
    inputSchema: {
      type: 'object',
      properties: {
        configuration: { type: 'string', description: '留空读取文件级自定义属性，填写配置名读取配置属性' },
      },
    },
  },
  {
    name: 'sw_property_set',
    description: '新增或更新自定义属性。',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string' },
        value: { type: 'string' },
        configuration: { type: 'string', default: '' },
      },
      required: ['name', 'value'],
    },
  },
  {
    name: 'sw_equation_list',
    description: '通过 IEquationMgr 读取全部全局变量与方程式及其求值结果。',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'sw_equation_set',
    description: '新增或修改全局变量/方程式（例如 "\"L\" = 100"）。',
    inputSchema: {
      type: 'object',
      properties: {
        equation: { type: 'string', description: '完整方程式文本，如 "\"W\" = 80"' },
        index: { type: 'integer', description: '可选修改已有索引；-1 为新增', default: -1 },
      },
      required: ['equation'],
    },
  },
  {
    name: 'sw_equation_delete',
    description: '按索引删除指定方程式。',
    inputSchema: {
      type: 'object',
      properties: {
        index: { type: 'integer', description: '方程式索引（0-based）' },
      },
      required: ['index'],
    },
  },

  // 5. Sketch & Dimensions
  {
    name: 'sw_sketch_read',
    description: '读取指定草图（或当前活动草图）的求解状态（fully_defined / under_defined / over_defined）、图元数量与尺寸。',
    inputSchema: {
      type: 'object',
      properties: {
        sketch_name: { type: 'string', description: '草图特征名，留空读取当前编辑中草图' },
      },
    },
  },
  {
    name: 'sw_sketch_create',
    description: '在指定基准面（默认 Top Plane / 上视基准面，兼容 Front/Right 中英文名称）创建草图并绘制矩形、圆、直线、圆弧或多边形（单位 mm）。',
    inputSchema: {
      type: 'object',
      properties: {
        plane: { type: 'string', description: '基准面名称，如 Top Plane / Front Plane / 上视基准面', default: 'Top Plane' },
        entities: {
          type: 'array',
          description: '草图图元列表',
          items: SKETCH_ENTITY_SCHEMA,
        },
        close_sketch: { type: 'boolean', description: '绘制完成后是否退出草图', default: true },
      },
      required: ['entities'],
    },
  },
  {
    name: 'sw_sketch_modify',
    description: '进入指定已有草图的编辑模式并追加图元（单位 mm）。',
    inputSchema: {
      type: 'object',
      properties: {
        sketch_name: { type: 'string' },
        entities: { type: 'array', items: SKETCH_ENTITY_SCHEMA },
        close_sketch: { type: 'boolean', default: true },
      },
      required: ['sketch_name', 'entities'],
    },
  },
  {
    name: 'sw_sketch_close',
    description: '退出当前草图编辑模式并重建。',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'sw_dimension_set',
    description: '按尺寸全名（如 D1@Sketch1 或 D1@Boss-Extrude1）修改尺寸值（线性单位 mm，角度单位度）。',
    inputSchema: {
      type: 'object',
      properties: {
        dimension_name: { type: 'string', description: '完整尺寸名，如 D1@Sketch1' },
        value: { type: 'number', description: '目标值（mm 或度）' },
        is_angle: { type: 'boolean', default: false },
        rebuild: { type: 'boolean', default: true },
      },
      required: ['dimension_name', 'value'],
    },
  },

  // 6. Solid Features & Hole Wizard
  {
    name: 'sw_feature_extrude',
    description: '拉伸凸台/基体（FeatureExtrusion3，单位 mm），自动选中指定草图或当前草图。',
    inputSchema: {
      type: 'object',
      properties: {
        sketch_name: { type: 'string', description: '要拉伸的草图名（留空使用最近/当前草图）' },
        depth: { type: 'number', description: '拉伸深度（mm）' },
        mid_plane: { type: 'boolean', description: '是否两侧对称拉伸', default: false },
        reverse: { type: 'boolean', description: '是否反向', default: false },
        merge: { type: 'boolean', description: '是否合并结果', default: true },
        draft_deg: { type: 'number', description: '拔模角度（度）', default: 0 },
      },
      required: ['depth'],
    },
  },
  {
    name: 'sw_feature_extrude_cut',
    description: '拉伸切除（FeatureCut4，单位 mm），支持给定深度或完全贯穿。',
    inputSchema: {
      type: 'object',
      properties: {
        sketch_name: { type: 'string', description: '切除草图名' },
        depth: { type: 'number', description: '切除深度（mm），through_all=true 时可忽略', default: 10 },
        through_all: { type: 'boolean', default: false },
        both_directions: { type: 'boolean', default: false },
        flip_side_to_cut: { type: 'boolean', default: false },
      },
    },
  },
  {
    name: 'sw_feature_revolve',
    description: '旋转凸台/基体（FeatureRevolve2，角度单位度）。',
    inputSchema: {
      type: 'object',
      properties: {
        sketch_name: { type: 'string' },
        angle_deg: { type: 'number', default: 360 },
        is_cut: { type: 'boolean', default: false },
        merge: { type: 'boolean', default: true },
      },
    },
  },
  {
    name: 'sw_feature_fillet',
    description: '对当前选中边/面或指定特征创建等半径圆角（单位 mm）。',
    inputSchema: {
      type: 'object',
      properties: {
        radius: { type: 'number', description: '圆角半径（mm）' },
        propagate_tangent: { type: 'boolean', default: true },
      },
      required: ['radius'],
    },
  },
  {
    name: 'sw_feature_chamfer',
    description: '对当前选中边/面创建倒角（单位 mm 与度）。',
    inputSchema: {
      type: 'object',
      properties: {
        width: { type: 'number', description: '倒角距离（mm）' },
        angle_deg: { type: 'number', description: '倒角角度（度）', default: 45 },
      },
      required: ['width'],
    },
  },
  {
    name: 'sw_feature_shell',
    description: '对当前零件抽壳（单位 mm，需先选中要移除的面或抽空心壳）。',
    inputSchema: {
      type: 'object',
      properties: {
        thickness: { type: 'number', description: '壁厚（mm）' },
        outward: { type: 'boolean', default: false },
      },
      required: ['thickness'],
    },
  },
  {
    name: 'sw_feature_hole',
    description: '创建简单直孔（SimpleHole2，单位 mm）。',
    inputSchema: {
      type: 'object',
      properties: {
        diameter: { type: 'number', description: '孔径（mm）' },
        depth: { type: 'number', description: '孔深（mm）', default: 10 },
        through_all: { type: 'boolean', default: false },
      },
      required: ['diameter'],
    },
  },
  {
    name: 'sw_feature_hole_gb',
    description: '调用 SOLIDWORKS 2026 原生 HoleWizard5 创建国标 GB（swStandardGB=13）/ ISO（8）/ ANSI_METRIC（1）异型孔（螺纹孔/沉头孔/沉孔/通孔）。',
    inputSchema: {
      type: 'object',
      properties: {
        hole_type: { type: 'string', enum: ['tap', 'counterbore', 'countersink', 'hole'], default: 'tap' },
        size: { type: 'string', description: '规格字符串，如 M6 / M8 / M10', default: 'M6' },
        depth: { type: 'number', description: '孔深（mm），through_all=true 时忽略', default: 15 },
        through_all: { type: 'boolean', default: false },
        standard: { type: 'string', enum: ['GB', 'ISO', 'ANSI_METRIC'], default: 'GB' },
      },
    },
  },
  {
    name: 'sw_feature_suppress',
    description: '压缩或解除压缩指定名称的特征。',
    inputSchema: {
      type: 'object',
      properties: {
        feature_name: { type: 'string' },
        suppress: { type: 'boolean', default: true },
      },
      required: ['feature_name'],
    },
  },
  {
    name: 'sw_feature_delete',
    description: '删除指定名称的特征（支持同时删除吸收的草图与子特征）。',
    inputSchema: {
      type: 'object',
      properties: {
        feature_name: { type: 'string' },
        delete_absorbed: { type: 'boolean', default: false },
        delete_children: { type: 'boolean', default: false },
      },
      required: ['feature_name'],
    },
  },

  // 7. Sheet Metal
  {
    name: 'sw_sheetmetal_read',
    description: '读取当前钣金零件的厚度、折弯半径、K 因子与展开状态（单位 mm）。',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'sw_sheetmetal_flatten',
    description: '展开或折叠当前钣金件（解除压缩/压缩 Flat-Pattern）。',
    inputSchema: {
      type: 'object',
      properties: {
        flatten: { type: 'boolean', default: true },
      },
    },
  },
  {
    name: 'sw_sheetmetal_convert',
    description: '将实体转换为钣金特征（需指定厚度与折弯半径，单位 mm）。',
    inputSchema: {
      type: 'object',
      properties: {
        thickness: { type: 'number', description: '板厚（mm）' },
        bend_radius: { type: 'number', description: '折弯内半径（mm）' },
        k_factor: { type: 'number', default: 0.44 },
      },
      required: ['thickness', 'bend_radius'],
    },
  },
  {
    name: 'sw_sheetmetal_set_parameters',
    description: '修改现有钣金件的板厚、折弯半径或 K 因子（单位 mm）。',
    inputSchema: {
      type: 'object',
      properties: {
        thickness: { type: 'number' },
        bend_radius: { type: 'number' },
        k_factor: { type: 'number' },
      },
    },
  },
  {
    name: 'sw_export_flat_pattern',
    description: '导出当前钣金件展开图 DXF（支持包含折弯线与成形特征）。',
    inputSchema: {
      type: 'object',
      properties: {
        output_path: { type: 'string', description: '输出 .dxf 完整路径' },
        include_bend_lines: { type: 'boolean', default: true },
        include_sketches: { type: 'boolean', default: false },
      },
      required: ['output_path'],
    },
  },

  // 8. Assembly & Mates
  {
    name: 'sw_assembly_components',
    description: '列出当前装配体中的所有零部件（名称、路径、配置、压缩/固定与约束状态）。',
    inputSchema: {
      type: 'object',
      properties: {
        top_level_only: { type: 'boolean', default: false },
      },
    },
  },
  {
    name: 'sw_assembly_insert',
    description: '向当前装配体插入指定零件或子装配体到给定坐标（mm）。',
    inputSchema: {
      type: 'object',
      properties: {
        file_path: { type: 'string' },
        configuration: { type: 'string', description: '可选指定插入配置名' },
        x: { type: 'number', default: 0 },
        y: { type: 'number', default: 0 },
        z: { type: 'number', default: 0 },
      },
      required: ['file_path'],
    },
  },
  {
    name: 'sw_component_transform',
    description: '读取或平移/旋转装配体中指定零部件的位姿（平移单位 mm，姿态使用 9 元素正交方向余弦矩阵）。',
    inputSchema: {
      type: 'object',
      properties: {
        component_name: { type: 'string' },
        dx: { type: 'number', default: 0 },
        dy: { type: 'number', default: 0 },
        dz: { type: 'number', default: 0 },
        x: { type: 'number', description: '绝对装配原点 X（mm，设置时覆盖 dx）' },
        y: { type: 'number', description: '绝对装配原点 Y（mm，设置时覆盖 dy）' },
        z: { type: 'number', description: '绝对装配原点 Z（mm，设置时覆盖 dz）' },
        rotation_axes: {
          type: 'array',
          items: { type: 'number' },
          minItems: 9,
          maxItems: 9,
          description: '9元素正交旋转基向量 [ux,uy,uz, vx,vy,vz, wx,wy,wz]（局部+X/+Y/+Z在世界坐标系中的方向）',
        },
      },
      required: ['component_name'],
    },
  },
  {
    name: 'sw_mate_list',
    description: '列出当前装配体的所有配合（名称、类型、压缩状态与错误/警告码）。',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'sw_mate_add',
    description: '对当前已选中或指定的两个实体添加配合（重合/同心/平行/垂直/相切/距离/角度/限制距离/限制角度；width 宽度配合需先按 mark=16 与 mark=1 预选宽度面与凸台面）。',
    inputSchema: {
      type: 'object',
      properties: {
        mate_type: { type: 'string', enum: ['coincident', 'concentric', 'parallel', 'perpendicular', 'tangent', 'distance', 'limit_distance', 'angle', 'limit_angle', 'width'], default: 'coincident' },
        entity1: MATE_ENTITY_SCHEMA,
        entity2: MATE_ENTITY_SCHEMA,
        distance: { type: 'number', description: '距离配合或限制距离当前值（mm）', default: 0 },
        min_distance: { type: 'number', description: '限制距离最小值（mm）' },
        max_distance: { type: 'number', description: '限制距离最大值（mm）' },
        angle_deg: { type: 'number', description: '角度配合或限制角度当前值（度）', default: 0 },
        min_angle_deg: { type: 'number', description: '限制角度最小值（度）' },
        max_angle_deg: { type: 'number', description: '限制角度最大值（度）' },
        align: { type: 'integer', enum: [0, 1, 2], description: '对齐方式：0=同向，1=反向，2=最近（默认）', default: 2 },
        flip: { type: 'boolean', default: false },
        lock_rotation: { type: 'boolean', description: '是否锁定旋转（同心配合适用）', default: false },
        rebuild: { type: 'boolean', default: true },
      },
    },
  },
  {
    name: 'sw_component_faces',
    description: '只读枚举装配体中指定零部件的圆柱面（直径、轴线、拾取点）与平面（法向、面积、拾取点），全部换算为装配体世界坐标（mm），用于按实测几何添加同心/重合配合。',
    inputSchema: {
      type: 'object',
      properties: {
        component_name: { type: 'string', description: '零部件实例名，如 A02_16-滚珠丝杆-A01标准件-1' },
        face_type: { type: 'string', enum: ['all', 'cylinder', 'plane'], default: 'all' },
        min_area_mm2: { type: 'number', default: 0.5 },
        max_faces: { type: 'integer', default: 60 },
      },
      required: ['component_name'],
    },
  },
  {
    name: 'sw_mate_drive',
    description: '驱动指定限位距离/限位角度/距离/角度配合到目标数值（mm或deg），强制重建并可选回读目标零部件的世界坐标与包围盒，用于三点行程实测验证。',
    inputSchema: {
      type: 'object',
      properties: {
        mate_name: { type: 'string', description: '配合特征名称，如 LimitDistance1' },
        value: { type: 'number', description: '目标值（距离为mm，角度为deg）' },
        is_angle: { type: 'boolean', description: '可选：是否为角度配合（默认按配合类型自动判定）' },
        verify_component: { type: 'string', description: '可选：驱动后回读其世界坐标与包围盒的零部件实例名' },
        rebuild: { type: 'boolean', default: true },
      },
      required: ['mate_name', 'value'],
    },
  },
  {
    name: 'sw_assembly_interference',
    description: '对当前装配体运行干涉检查（InterferenceDetectionManager），返回干涉体积（mm3）与冲突零件对。',
    inputSchema: {
      type: 'object',
      properties: {
        treat_coincidence_as_interference: { type: 'boolean', default: false },
      },
    },
  },

  // 9. Drawing & Export
  {
    name: 'sw_drawing_read',
    description: '读取当前工程图的图纸页、视图列表、比例与引用模型。',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'sw_drawing_properties',
    description: '读取当前工程图当前图纸页的幅面、比例与投影方式（第一角/第三角）。',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'sw_sheet_list',
    description: '列出当前工程图的所有图纸页名称及当前活动页。',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'sw_view_list',
    description: '列出当前图纸页中的所有工程视图（名称、比例、位置、引用模型）。',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'sw_table_bom',
    description: '读取当前工程图中的材料明细表（BOM）全部行列数据。',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'sw_export_part',
    description: '将当前零件或装配体导出为 STEP (.step/.stp)、Parasolid (.x_t)、IGES (.igs)、STL (.stl) 或 3MF，不改动原档路径。',
    inputSchema: {
      type: 'object',
      properties: {
        output_path: { type: 'string', description: '导出文件完整路径（按扩展名决定格式）' },
      },
      required: ['output_path'],
    },
  },
  {
    name: 'sw_export_drawing',
    description: '将当前工程图导出为 PDF 或 DWG/DXF。',
    inputSchema: {
      type: 'object',
      properties: {
        output_path: { type: 'string', description: '导出路径（.pdf / .dwg / .dxf）' },
      },
      required: ['output_path'],
    },
  },

  // 10. Native COM Escape Hatch & Selection
  {
    name: 'sw_select_by_id',
    description: '通过 SelectByID2 选中指定名称和类型的实体（坐标单位 mm）。',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', default: '' },
        type: { type: 'string', description: '如 PLANE / SKETCH / BODYFEATURE / FACE / EDGE / COMPONENT' },
        x: { type: 'number', default: 0 },
        y: { type: 'number', default: 0 },
        z: { type: 'number', default: 0 },
        append: { type: 'boolean', default: false },
        mark: { type: 'integer', default: 0 },
      },
      required: ['type'],
    },
  },
  {
    name: 'sw_api_call',
    description: '原生 SOLIDWORKS 2026 COM 逃生口（严格使用米与弧度！禁止 ExitApp/CloseDoc/RunMacro/SaveAs 等高危与阻塞成员，且禁止下划线开头内部属性，全量记录日志）。',
    inputSchema: {
      type: 'object',
      properties: {
        target: { type: 'string', enum: ['app', 'doc', 'feature_mgr', 'sketch_mgr', 'extension', 'equation_mgr'], default: 'doc' },
        member: { type: 'string', description: 'COM 方法或属性名（须以字母开头）' },
        args: {
          type: 'array',
          items: {
            anyOf: [
              { type: 'string' },
              { type: 'number' },
              { type: 'boolean' },
              { type: 'null' },
            ],
          },
          description: '参数数组（米/弧度）',
          default: [],
        },
        is_property: { type: 'boolean', default: false },
        rebuild: { type: 'boolean', default: false },
      },
      required: ['member'],
    },
  },
];
